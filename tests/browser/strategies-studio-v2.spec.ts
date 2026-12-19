/**
 * 전략 스튜디오 v2 (`/strategies`) 7탭 UI/UX 및 실제 `/api/research/*` 연동 E2E 검증 9대 시나리오.
 * - `page.route` 가로채기 없이 격리 실백엔드 서버의 동적 루프백 동일 origin(`http://127.0.0.1:<port>`)으로 직접 검증한다.
 * - 전 9개 시나리오 공통 네트워크 감시에서 `/api/kis/order`, `/api/kis/strategies/run`, `POST /api/trading-settings/draft`
 *   호출 0건을 단언한다.
 * - 전역 긴급정지 등 상태 변경 테스트는 격리 서버에서 수행하고 `finally`에서 원복·종료한다.
 */
import { expect, test, type Page, type Request } from '@playwright/test';
import { listenFixtureServer } from './e2e-port';

/** 전 시나리오 공통 금지 요청 수집기. */
let forbiddenRequests: string[] = [];
let activePageRequestListener: ((req: Request) => void) | null = null;

test.beforeEach(({ page }) => {
  forbiddenRequests = [];
  activePageRequestListener = req => {
    const pathname = new URL(req.url()).pathname;
    if (
      pathname === '/api/kis/order' ||
      pathname === '/api/kis/strategies/run' ||
      (req.method() === 'POST' && pathname === '/api/trading-settings/draft')
    ) {
      forbiddenRequests.push(`${req.method()} ${pathname}`);
    }
  };
  page.on('request', activePageRequestListener);
});

test.afterEach(({ page }) => {
  if (activePageRequestListener) {
    page.off('request', activePageRequestListener);
    activePageRequestListener = null;
  }
  expect(
    forbiddenRequests,
    `금지된 주문·전략실행·계약초안 API 요청이 감지되었습니다: ${forbiddenRequests.join(', ')}`,
  ).toEqual([]);
});

/** 워크스페이스 초기 연결 안정화 대기(데스크톱·모바일 공통). */
async function waitWorkbenchReady(page: Page) {
  await expect(page.getByRole('group', { name: '로컬 상태', exact: true })).toContainText('정상');
}

/**
 * 격리 메모리 서버를 동적 루프백 포트(`127.0.0.1:0`)로 기동해 동일 origin 앱+API를 직접 제공한다.
 * - `page.route` 프록시/모킹 없이 실제 정적 `dist/`와 `/api/research/*`에 직접 연결한다.
 */
async function mountIsolatedResearchFixture(researchOptions?: { iterationDelayMs?: number }) {
  const { Store } = await import('../../server/store.ts');
  const { makeServer } = await import('../../server/http.ts');
  const { KisClient } = await import('../../server/kis.ts');

  const store = new Store(':memory:');
  const server = makeServer(
    store,
    new KisClient({ key: '', secret: '', account: '', product: '' }),
    [0],
    undefined,
    undefined,
    undefined,
    undefined,
    researchOptions,
  );
  const actualPort = await listenFixtureServer(server);
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  return {
    port: actualPort,
    baseUrl,
    async dispose() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    },
  };
}

test('시나리오 1: 7탭 WAI-ARIA roving tabindex, URL ?tab= 동기화(?environment= 보존), 게놈 빌더 저장·Diff, 검증 랩 렌더링', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    await page.goto(`${fixture.baseUrl}/strategies?environment=kis-paper`);
    await waitWorkbenchReady(page);

    const tablist = page.getByRole('tablist', { name: '전략 스튜디오 영역' });
    const tabs = tablist.getByRole('tab');
    await expect(tabs).toHaveCount(8);
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(0)).toHaveAttribute('tabindex', '0');
    await expect(tabs.nth(1)).toHaveAttribute('tabindex', '-1');

    // 키보드 ArrowRight / End / Home roving tabindex 및 ?environment= 보존 확인
    await tabs.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(/tab=evolution.*environment=kis-paper$/);

    await page.keyboard.press('End');
    await expect(tabs.nth(7)).toBeFocused();
    await expect(page).toHaveURL(/tab=operations.*environment=kis-paper$/);

    await page.keyboard.press('Home');
    await expect(tabs.nth(0)).toBeFocused();
    await expect(page).toHaveURL(/tab=overview.*environment=kis-paper$/);

    // 게놈 빌더 탭: P1 알파 + 적응형 가드레일 추가 후 저장 및 Diff 비교
    await tabs.nth(2).click();
    await expect(page).toHaveURL(/tab=genomes/);
    await page.getByLabel('게놈 패밀리').selectOption('p1_alpha');
    await page.getByLabel('게놈 신호 유형').selectOption('ts_momentum');
    await page.getByLabel('포지션 사이징').selectOption('atr_risk');
    await page.getByLabel('추가할 적응형 가드레일').selectOption('drawdown_throttle');
    await page.getByRole('button', { name: '가드레일 추가', exact: true }).click();
    await page.getByLabel('게놈 메모').fill('E2E 시나리오1 P1 가드레일 게놈');
    await page.getByRole('button', { name: '게놈 저장', exact: true }).click();
    await expect(page.getByText(/게놈 저장 완료:/)).toBeVisible();
    await expect(page.getByText('research_only').first()).toBeVisible();

    // 검증 랩 탭 확인
    await tabs.nth(4).click();
    await expect(page).toHaveURL(/tab=validation/);
    await expect(page.getByText('진단 전용', { exact: true })).toBeVisible();
    await expect(page.getByTestId('client-bootstrap-disclaimer')).toContainText(
      '클라이언트 재표본 분포 (참고용 — 공식 승격 CI는 서버 Ablation 기준)',
    );
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 2: 고정 seed 진화 라운드 완료 → 완료 후 무재조회(1.5초 ≤ 1회) · 결정론 일치 · 새로고침 복원', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    await page.goto(`${fixture.baseUrl}/strategies?tab=evolution`);
    await waitWorkbenchReady(page);

    // 1회차 고정 시드 실행
    await page.getByLabel('연구 데이터셋').selectOption('synthetic-regime-benchmark');
    await page.getByLabel('탐색 모드').selectOption('evolution');
    await page.getByLabel('예산 프리셋').selectOption('quick');
    await page.getByLabel('결정론 시드').fill('20261203');
    const selectedParent = await page.getByLabel('부모 게놈').inputValue();
    await page.getByRole('button', { name: '진화 라운드 시작', exact: true }).click();

    const statusBox = page.getByTestId('evolution-run-status');
    await expect(statusBox).toContainText('완료', { timeout: 30_000 });
    const firstRunId = (await page.getByTestId('active-run-id').textContent())?.trim() ?? '';
    const firstChampId = (await page.getByTestId('champion-genome-id').textContent())?.trim() ?? '';
    const firstChampHash = (await page.getByTestId('champion-hash').textContent())?.trim() ?? '';
    expect(firstRunId).toMatch(/^run-/);
    expect(firstChampId).toMatch(/^[a-f0-9]{64}$/);
    expect(firstChampHash).toMatch(/^[a-f0-9]{64}$/);

    // B1 회귀 단언: 완료 후 1.5초 대기 동안 GET /api/research/runs/:id 및 /api/research/overview 추가 호출 각 <= 1회
    await page.waitForTimeout(250);
    let postRunDetailGets = 0;
    let postOverviewGets = 0;
    const idleWatcher = (req: Request) => {
      if (req.method() !== 'GET') return;
      const pathname = new URL(req.url()).pathname;
      if (pathname === `/api/research/runs/${firstRunId}`) postRunDetailGets += 1;
      if (pathname === '/api/research/overview') postOverviewGets += 1;
    };
    page.on('request', idleWatcher);
    await page.waitForTimeout(1500);
    page.off('request', idleWatcher);
    expect(postRunDetailGets, '완료 후 GET /api/research/runs/:id 무한 재조회 발생').toBeLessThanOrEqual(1);
    expect(postOverviewGets, '완료 후 GET /api/research/overview 무한 재조회 발생').toBeLessThanOrEqual(1);

    // 페이지 새로고침 후 동일 run 및 챔피언 결과 유지 검증
    await page.reload();
    await waitWorkbenchReady(page);
    await expect(page.getByTestId('active-run-id')).toHaveText(firstRunId);
    await expect(page.getByTestId('champion-genome-id')).toHaveText(firstChampId);
    await expect(page.getByTestId('champion-hash')).toHaveText(firstChampHash);
    await expect(statusBox).toContainText('완료');

    // 검증 랩에서 실측 WFO · CPCV(진단 전용) · PSR/DSR · 부트스트랩 히스토그램 SVG · 비용 스트레스 확인
    await page.getByRole('tab', { name: '검증 랩', exact: true }).click();
    await expect(page.getByText('Purged Expanding Walk-Forward 폴드별 OOS 성과표')).toBeVisible();
    await expect(page.getByText('진단 전용', { exact: true })).toBeVisible();
    await expect(page.getByText('×0.5 (완화 차단)')).toBeVisible();
    await expect(page.getByText('×3 (3배 극한 스트레스)')).toBeVisible();
    await expect(page.getByRole('img', { name: /블록 부트스트랩/ })).toBeVisible();

    // 동일 시드·동일 부모 게놈 2회차 실행 → 챔피언 게놈 해시 100% 결정론 일치 검증
    await page.getByRole('tab', { name: '진화 랩', exact: true }).click();
    await page.getByLabel('부모 게놈').selectOption(selectedParent);
    await page.getByLabel('결정론 시드').fill('20261203');
    await page.getByRole('button', { name: '진화 라운드 시작', exact: true }).click();
    await expect(page.getByTestId('active-run-id')).not.toHaveText(firstRunId, { timeout: 10_000 });
    await expect(statusBox).toContainText('완료', { timeout: 30_000 });
    const secondChampHash = (await page.getByTestId('champion-hash').textContent())?.trim() ?? '';
    expect(secondChampHash).toBe(firstChampHash);
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 3: 진화 라운드 일시정지(pause) · 재개(resume) · 중단(cancel) 및 중단 후 부분 결과 보존', async ({
  page,
}) => {
  // 결정론 워커 지연(350ms/iter)으로 pause → resume → cancel 전이를 100% 안정 검증
  const fixture = await mountIsolatedResearchFixture({ iterationDelayMs: 350 });
  try {
    await page.goto(`${fixture.baseUrl}/strategies?tab=evolution`);
    await waitWorkbenchReady(page);

    await page.getByLabel('예산 프리셋').selectOption('deep');
    await page.getByLabel('결정론 시드').fill('pause-resume-cancel-77');
    await page.getByRole('button', { name: '진화 라운드 시작', exact: true }).click();

    const statusBox = page.getByTestId('evolution-run-status');
    await expect(statusBox).toContainText(/실행 중|대기 중/, { timeout: 10_000 });

    // 일시정지
    const pauseBtn = page.getByRole('button', { name: '일시정지', exact: true });
    await expect(pauseBtn).toBeEnabled({ timeout: 10_000 });
    await pauseBtn.click();
    await expect(statusBox).toContainText('일시정지', { timeout: 10_000 });

    // 재개
    const resumeBtn = page.getByRole('button', { name: '재개', exact: true });
    await expect(resumeBtn).toBeEnabled();
    await resumeBtn.click();
    await expect(statusBox).toContainText(/실행 중|대기 중/, { timeout: 10_000 });

    // 중단 및 부분 결과 보존 확인
    const cancelBtn = page.getByRole('button', { name: '라운드 중단', exact: true });
    await expect(cancelBtn).toBeEnabled();
    await cancelBtn.click();
    await expect(statusBox).toContainText('중단됨 (부분 보존)', { timeout: 10_000 });
    await expect(page.getByTestId('cancelled-partial-notice')).toBeVisible();
    const preservedChamp = (await page.getByTestId('champion-genome-id').textContent())?.trim() ?? '';
    expect(preservedChamp).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 4: 계통수(role=tree) 키보드 탐색 및 스테핑 스톤 분기(branch) → 자식 노드 표시', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    await page.goto(`${fixture.baseUrl}/strategies?tab=evolution`);
    await waitWorkbenchReady(page);

    // 기준 라운드 1회 완료
    await page.getByLabel('예산 프리셋').selectOption('quick');
    await page.getByLabel('결정론 시드').fill('lineage-root-11');
    await page.getByRole('button', { name: '진화 라운드 시작', exact: true }).click();
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });

    // role="tree" 키보드 탐색(ArrowDown / ArrowUp / Enter)
    const tree = page.getByRole('tree', { name: '전략 계통수' });
    const items = tree.getByRole('treeitem');
    const countBefore = await items.count();
    expect(countBefore).toBeGreaterThanOrEqual(2);

    await items.first().focus();
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(items.nth(1)).toHaveAttribute('aria-selected', 'true');

    // 선택 노드에서 스테핑 스톤 분기 실행
    const prevRunId = (await page.getByTestId('active-run-id').textContent())?.trim() ?? '';
    await page.getByRole('button', { name: '스테핑 스톤에서 분기', exact: true }).click();
    await expect(page.getByTestId('active-run-id')).not.toHaveText(prevRunId, { timeout: 10_000 });
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });

    // 계통수에 자식 노드(aria-level >= 2) 표시 확인
    const childNodes = tree.locator('[role="treeitem"][data-depth="2"], [role="treeitem"][data-depth="3"]');
    await expect(childNodes.first()).toBeVisible({ timeout: 10_000 });
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 5: 가드레일 Ablation 탭 미산출(404 idle) 수동 계산 버튼 -> POST 202 폴링 -> U/H/E 3행 비교표 · 95% CI · SVG · 발견 근거 표시', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    await page.goto(`${fixture.baseUrl}/strategies?tab=guardrails`);
    await waitWorkbenchReady(page);

    // 보수적 기본값: 미산출 시 자동 CPU 연산 없이 수동 계산 버튼만 표시
    await expect(page.getByTestId('ablation-idle')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('ablation-3arm-table')).toHaveCount(0);

    // 명시적 수동 버튼 클릭 -> POST 202 -> 폴링 -> 200 렌더링 확인
    await page.getByTestId('ablation-compute-btn').click();

    const table = page.getByTestId('ablation-3arm-table');
    await expect(table).toBeVisible({ timeout: 20_000 });
    await expect(table.locator('tbody tr[data-arm-row="U"]')).toHaveCount(1);
    await expect(table.locator('tbody tr[data-arm-row="H"]')).toHaveCount(1);
    await expect(table.locator('tbody tr[data-arm-row="E"]')).toHaveCount(1);

    // 95% CI 테이블 확인
    const ciTable = page.getByTestId('ablation-ci-table');
    await expect(ciTable).toBeVisible();
    await expect(ciTable).toContainText('E − U');
    await expect(ciTable).toContainText('E − H');

    // 인라인 SVG 3팔 자산곡선 겹침 차트 + LOO 기여도 막대 SVG 확인
    const eqSvg = page.getByRole('img', { name: /3팔 누적 수익률 겹침 차트/ });
    await expect(eqSvg).toBeVisible();
    await expect(eqSvg.locator('polyline[data-arm="U"]')).toHaveCount(1);
    await expect(eqSvg.locator('polyline[data-arm="H"]')).toHaveCount(1);
    await expect(eqSvg.locator('polyline[data-arm="E"]')).toHaveCount(1);

    await expect(page.getByRole('img', { name: /LOO 기여도/ })).toBeVisible();
    await expect(page.getByTestId('guardrail-evidence-panel')).toBeVisible();
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 6: DEMO Shadow Arena 토너먼트 + 후보 승격 판정 사유 코드·명시적 판정 텍스트 + KIS 주문 API 0건 단언', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    // 1. 완료 라운드 1회 생성
    await page.goto(`${fixture.baseUrl}/strategies?tab=evolution`);
    await waitWorkbenchReady(page);
    await page.getByLabel('예산 프리셋').selectOption('quick');
    await page.getByLabel('결정론 시드').fill('arena-promo-99');
    await page.getByRole('button', { name: '진화 라운드 시작', exact: true }).click();
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });

    // 2. 아레나·승격 탭 이동 → Shadow Arena 실행
    await page.getByRole('tab', { name: '아레나·승격', exact: true }).click();
    await page.getByLabel('Arena 배속 모드').selectOption('batch');
    await page.getByRole('button', { name: '아레나 시작', exact: true }).click();

    await expect(page.getByTestId('arena-leaderboard-section')).toBeVisible({ timeout: 20_000 });
    const finalHash = (await page.getByTestId('arena-final-hash').textContent())?.trim() ?? '';
    expect(finalHash).toMatch(/^[a-f0-9]{64}$/);

    // 3. 승격 후보 판정 실행 → 합성 데이터셋 거부 사유 코드 및 명시적 통과/미충족 텍스트 확인
    await page.getByRole('button', { name: '승격 후보 판정 실행', exact: true }).click();
    const candList = page.getByTestId('candidates-list');
    await expect(candList).toBeVisible({ timeout: 20_000 });
    await expect(candList).toContainText(/SYNTHETIC_NOT_PROMOTABLE|INSUFFICIENT_DATA/);
    await expect(candList).toContainText('미충족');
    await expect(candList).toContainText('통과');

    // /settings/trading 이동 링크 존재 확인 (주문 버튼 0건, 금지 API 0건은 afterEach에서 공통 단언)
    await expect(page.getByRole('link', { name: /\/settings\/trading/ }).first()).toHaveAttribute(
      'href',
      '/settings/trading',
    );
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 7: 전역 긴급정지(POST /api/risk/halt) ON → Arena·승격 비활성·배너 표시, 오프라인 연구 허용 (종료 시 복구)', async ({
  page,
  request,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  await request.post(`${fixture.baseUrl}/api/risk/halt`, {
    headers: { 'X-Workbench': 'local', 'Content-Type': 'application/json' },
    data: { halted: true },
  });

  try {
    await page.goto(`${fixture.baseUrl}/strategies?tab=arena`);
    await waitWorkbenchReady(page);

    // 전역 긴급정지 경고 배너 확인
    const banner = page.getByTestId('global-halt-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('전역 긴급정지 활성 중 — 오프라인 연구만 허용, 아레나·승격·주문 차단됨');

    // Arena 시작 및 승격 후보 판정 버튼 비활성화 확인
    await expect(page.getByRole('button', { name: '아레나 시작', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '승격 후보 판정 실행', exact: true })).toBeDisabled();
    await expect(page.getByTestId('arena-halt-block')).toBeVisible();
    await expect(page.getByTestId('promotion-halt-block')).toBeVisible();

    // 오프라인 연구(진화 랩)는 허용 및 안내 문구 확인
    await page.getByRole('tab', { name: '진화 랩', exact: true }).click();
    await expect(page.getByText(/전역 긴급정지 활성 중에도 오프라인 연구\(Plane R\) 진화 라운드는 허용됩니다/)).toBeVisible();
    const startRunBtn = page.getByRole('button', { name: '진화 라운드 시작', exact: true });
    await expect(startRunBtn).toBeEnabled();
    await page.getByLabel('예산 프리셋').selectOption('quick');
    await page.getByLabel('결정론 시드').fill('halted-offline-ok-1');
    await startRunBtn.click();
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });
  } finally {
    await request
      .post(`${fixture.baseUrl}/api/risk/halt`, {
        headers: { 'X-Workbench': 'local', 'Content-Type': 'application/json' },
        data: { halted: false },
      })
      .catch(() => {});
    await fixture.dispose();
  }
});

test('시나리오 8: Live 단계 영구 잠금(aria-disabled=true · 클릭 무효과 0요청), Candidate 0건 빈 상태, 표본 부족 정직 배지', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    await page.goto(`${fixture.baseUrl}/strategies`);
    await waitWorkbenchReady(page);

    // 4평면 Plane L 영구 잠금 및 클릭 무효과(요청 0건 + URL·속성 불변) 검증
    const planeL = page.getByTestId('plane-l-locked');
    await expect(planeL).toHaveAttribute('aria-disabled', 'true');
    await expect(planeL).toContainText('영구 잠금');
    await expect(planeL).toContainText('코드 경로 부재');

    await page.waitForTimeout(200);
    const planeLUrlBefore = page.url();
    const planeLClickRequests: string[] = [];
    const planeLWatcher = (req: Request) => {
      const pathname = new URL(req.url()).pathname;
      if (!(req.method() === 'GET' && pathname === '/api/state')) {
        planeLClickRequests.push(`${req.method()} ${pathname}`);
      }
    };
    page.on('request', planeLWatcher);
    await planeL.click({ force: true });
    await page.waitForTimeout(300);
    page.off('request', planeLWatcher);
    expect(planeLClickRequests, 'Plane L 클릭 시 네트워크 요청이 발생했습니다').toEqual([]);
    expect(page.url()).toBe(planeLUrlBefore);
    await expect(planeL).toHaveAttribute('aria-disabled', 'true');

    // 데이터 표본 부족 정직 배지 및 합성 데이터셋 승격 불가 배지 확인
    const obsDataset = page.locator('[data-dataset-id="observed-daily-local"]');
    await expect(obsDataset).toContainText('표본 부족 · 승격 불가 (INSUFFICIENT_DATA)');
    const synthDataset = page.locator('[data-dataset-id="synthetic-regime-benchmark"]');
    await expect(synthDataset).toContainText('연구·RSI 실증 전용 (승격 영구 불가)');

    // 아레나·승격 탭: Live 스테퍼 영구 잠금 클릭 무효과 및 Candidate 0건 빈 상태 확인
    await page.getByRole('tab', { name: '아레나·승격', exact: true }).click();
    const liveStage = page.getByTestId('live-stage-locked');
    await expect(liveStage).toHaveAttribute('aria-disabled', 'true');
    await expect(liveStage).toContainText('영구 잠금');
    await expect(page.getByTestId('candidates-empty-state')).toContainText('승격 후보 0건');

    await page.waitForTimeout(200);
    const liveUrlBefore = page.url();
    const liveClickRequests: string[] = [];
    const liveWatcher = (req: Request) => {
      const pathname = new URL(req.url()).pathname;
      if (!(req.method() === 'GET' && pathname === '/api/state')) {
        liveClickRequests.push(`${req.method()} ${pathname}`);
      }
    };
    page.on('request', liveWatcher);
    await liveStage.click({ force: true });
    await page.waitForTimeout(300);
    page.off('request', liveWatcher);
    expect(liveClickRequests, 'Live 스테퍼 클릭 시 네트워크 요청이 발생했습니다').toEqual([]);
    expect(page.url()).toBe(liveUrlBefore);
    await expect(liveStage).toHaveAttribute('aria-disabled', 'true');
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 9: 390×844 및 320×568 모바일 뷰포트 전 7탭(긴 영문 사유 코드 포함) 가로 오버플로 0 · 터치 타깃 >= 44px · SVG 실표시 글자 >= 11px 검증', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    // 실데이터(완료 라운드 + Shadow Arena 리더보드 + 거부 사유 코드 포함 승격 후보) 사전 적재
    const postHeaders = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
    const startedRun = (await (
      await fetch(`${fixture.baseUrl}/api/research/runs`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({
          datasetId: 'synthetic-regime-benchmark',
          mode: 'evolution',
          budgetPreset: 'quick',
          seed: 'mobile-ovf-320',
        }),
      })
    ).json()) as { run: { id: string } };
    let completedRunId = '';
    for (let i = 0; i < 60; i++) {
      const detail = (await (
        await fetch(`${fixture.baseUrl}/api/research/runs/${startedRun.run.id}`)
      ).json()) as { run: { id: string; state: string } };
      if (detail.run.state === 'completed') {
        completedRunId = detail.run.id;
        break;
      }
      await page.waitForTimeout(250);
    }
    expect(completedRunId).toBeTruthy();

    const genomesRes = (await (
      await fetch(`${fixture.baseUrl}/api/research/genomes?limit=10`)
    ).json()) as { genomes: Array<{ genomeId: string }> };
    const arenaStart = (await (
      await fetch(`${fixture.baseUrl}/api/research/arena/start`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({
          genomeIds: genomesRes.genomes.slice(0, 2).map(g => g.genomeId),
          datasetId: 'synthetic-regime-benchmark',
          speedMode: 'batch',
        }),
      })
    ).json()) as { arena: { id: string; revision: number } };
    await fetch(`${fixture.baseUrl}/api/research/arena/${arenaStart.arena.id}/step`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ expectedRevision: arenaStart.arena.revision }),
    });
    await fetch(`${fixture.baseUrl}/api/research/runs/${completedRunId}/candidates`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({}),
    });

    const tabNames = ['개요', '진화 랩', '게놈 빌더', '가드레일 Ablation', '검증 랩', '아레나·승격', '운영 전략'];

    for (const vp of [
      { label: '390x844', width: 390, height: 844 },
      { label: '320x568', width: 320, height: 568 },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`${fixture.baseUrl}/strategies`);
      await waitWorkbenchReady(page);

      for (const name of tabNames) {
        const tabBtn = page.getByRole('tab', { name, exact: true });
        const box = await tabBtn.boundingBox();
        expect(box, `모바일(${vp.label}) 탭 버튼 박스 누락: ${name}`).not.toBeNull();
        expect(box!.height, `모바일(${vp.label}) 탭 터치 타깃 높이 < 44px: ${name}`).toBeGreaterThanOrEqual(44);

        await tabBtn.click();
        if (name === '아레나·승격') {
          await expect(page.getByTestId('candidates-list')).toBeVisible({ timeout: 10_000 });
          await expect(page.getByTestId('candidates-list')).toContainText(/SYNTHETIC_NOT_PROMOTABLE|INSUFFICIENT_DATA/);
          // 호환 계약 DTO <details>를 펼친 상태에서도 가로 오버플로 0px 확인
          const dtoSummary = page.locator('[data-testid="candidates-list"] details summary').first();
          if (await dtoSummary.isVisible()) {
            await dtoSummary.click();
          }
        }
        if (name === '가드레일 Ablation') {
          await expect(page.getByTestId('ablation-3arm-table')).toBeVisible({ timeout: 20_000 });
        }

        const metrics = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          innerWidth: window.innerWidth,
        }));
        expect(
          metrics.scrollWidth,
          `모바일(${vp.label}) 가로 오버플로 발생 (${name} 탭): scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
        ).toBeLessThanOrEqual(metrics.clientWidth);
      }

      if (vp.width === 390) {
        // 주요 액션 버튼 터치 타깃 >= 44px 확인 (진화 랩)
        await page.getByRole('tab', { name: '진화 랩', exact: true }).click();
        for (const btnName of ['진화 라운드 시작', '일시정지', '재개', '라운드 중단']) {
          const box = await page.getByRole('button', { name: btnName, exact: true }).boundingBox();
          expect(box, `버튼 박스 누락: ${btnName}`).not.toBeNull();
          expect(box!.height, `버튼 터치 타깃 높이 < 44px: ${btnName}`).toBeGreaterThanOrEqual(44);
        }

        // 가드레일 Ablation 탭 SVG 내부 모든 <text> 실표시 크기 >= 11px 검증
        await page.getByRole('tab', { name: '가드레일 Ablation', exact: true }).click();
        await expect(page.getByTestId('ablation-3arm-table')).toBeVisible({ timeout: 20_000 });
        const minSvgEffectiveFont = await page.evaluate(() => {
          const panel = document.querySelector('[role="tabpanel"]:not([hidden])');
          if (!panel) return 0;
          const svgs = Array.from(panel.querySelectorAll('svg.sv2-svg'));
          let minEffective = Infinity;
          for (const svg of svgs) {
            const vb = svg.getAttribute('viewBox')?.trim().split(/\s+/).map(Number);
            const svgRect = svg.getBoundingClientRect();
            const scale = vb && vb.length === 4 && vb[2] > 0 ? svgRect.width / vb[2] : 1;
            for (const txt of Array.from(svg.querySelectorAll('text'))) {
              if (!(txt.textContent || '').trim()) continue;
              const fs = parseFloat(getComputedStyle(txt).fontSize) || Number(txt.getAttribute('font-size')) || 0;
              const eff = fs * scale;
              if (eff < minEffective) minEffective = eff;
            }
          }
          return Number.isFinite(minEffective) ? minEffective : 0;
        });
        expect(minSvgEffectiveFont, '390px 모바일 SVG 실표시 글자 크기 < 11px').toBeGreaterThanOrEqual(11);
      }
    }
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 10 (R2 회귀): 후보 최초 로딩 중 0건 조기 미노출 및 개요·상세 RSI 공유 세대 역전 차단', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  let releaseCandidates: () => void = () => {};
  let releaseSlowOverviewRsi: () => void = () => {};
  try {
    // 1. 후보 최초 응답 보류 중에는 로딩 안내만 표시하고 "승격 후보 0건"을 조기 표시하지 않음
    let candidatesReleased = false;
    let heldCandCount = 0;
    const candidatesGate = new Promise<void>(resolve => {
      releaseCandidates = () => {
        candidatesReleased = true;
        resolve();
      };
    });
    await page.route('**/api/research/candidates**', async route => {
      if (!candidatesReleased) {
        heldCandCount += 1;
        await candidatesGate;
      }
      await route.continue();
    });

    await page.goto(`${fixture.baseUrl}/strategies?tab=arena`);
    await waitWorkbenchReady(page);
    await expect.poll(() => heldCandCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
    await expect(page.getByTestId('candidates-loading-state')).toBeVisible();
    await expect(page.getByTestId('candidates-empty-state')).toHaveCount(0);

    releaseCandidates();
    await expect(page.getByTestId('candidates-empty-state')).toBeVisible({ timeout: 10_000 });
    await page.unroute('**/api/research/candidates**');

    // 2. 개요 RSI(늦은 200 성공)가 최신 상세 RSI(503 오류 배너)를 덮어쓰지 못함을 검증
    await page.goto(`${fixture.baseUrl}/strategies`);
    await waitWorkbenchReady(page);
    await expect(page.getByRole('button', { name: '연구 상태 새로고침', exact: true })).toBeEnabled();

    const slowOverviewRsiGate = new Promise<void>(resolve => {
      releaseSlowOverviewRsi = resolve;
    });
    let rsiCallCount = 0;
    await page.route('**/api/research/rsi-runs', async route => {
      rsiCallCount += 1;
      if (rsiCallCount === 1) {
        await slowOverviewRsiGate;
        await route.continue();
        return;
      }
      if (rsiCallCount === 2) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'RSI_TEMP_UNAVAILABLE', error: 'RSI 저장소 일시 점검 중' }),
        });
        return;
      }
      await route.continue();
    });

    // 개요 새로고침으로 1번째 RSI 요청을 보류시킨 뒤 진화 랩 진입 → 2번째 상세 RSI(503) 유발
    await page.getByRole('button', { name: '연구 상태 새로고침', exact: true }).click();
    await expect.poll(() => rsiCallCount, { timeout: 5_000 }).toBe(1);
    await page.getByRole('tab', { name: '진화 랩', exact: true }).click();
    const rsiAlert = page.getByTestId('evolution-rsi-error');
    await expect(rsiAlert).toBeVisible({ timeout: 10_000 });
    await expect(rsiAlert).toContainText('RSI 저장소 일시 점검 중');

    // 보류된 1번째(개요) RSI 200 응답을 뒤늦게 해제해도 최신 503 오류 배너가 유지되어야 함
    releaseSlowOverviewRsi();
    await page.waitForTimeout(350);
    await expect(rsiAlert).toBeVisible();
    await page.unroute('**/api/research/rsi-runs');
  } finally {
    releaseCandidates();
    releaseSlowOverviewRsi();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});

test('시나리오 11 (R2 회귀): 시작 멱등키 재사용(중복 생성 0) · 활성 폴링 503 후 자동 복구 · 지연 제어 응답 run B 보호', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture({ iterationDelayMs: 260 });
  let releaseDelayedPause: () => void = () => {};
  try {
    await page.goto(`${fixture.baseUrl}/strategies?tab=evolution`);
    await waitWorkbenchReady(page);

    // 1. 첫 POST /api/research/runs를 실서버에 전달해 생성되게 둔 뒤 브라우저 응답만 유실(abort) → 재클릭 시 동일 idempotencyKey 재사용 검증
    const seenStartKeys: string[] = [];
    let simulatedLoss = false;
    await page.route('**/api/research/runs', async route => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      const rawBody = route.request().postData() ?? '{}';
      const parsed = JSON.parse(rawBody) as { idempotencyKey?: string };
      if (parsed.idempotencyKey) seenStartKeys.push(parsed.idempotencyKey);

      if (!simulatedLoss) {
        simulatedLoss = true;
        // 실서버에는 정상 전달해 run 1건을 생성한 뒤 클라이언트 응답만 유실 시뮬레이션
        await fetch(route.request().url(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: rawBody,
        });
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await page.getByLabel('예산 프리셋').selectOption('quick');
    await page.getByLabel('결정론 시드').fill('idem-recover-88');
    const startBtn = page.getByRole('button', { name: '진화 라운드 시작', exact: true });
    await startBtn.click();
    await expect(page.getByText(/네트워크 요청 실패/)).toBeVisible({ timeout: 10_000 });

    // 동일 입력 재클릭 → 보관된 동일 idempotencyKey 재사용으로 중복 run 없이 동일 run 복원
    await startBtn.click();
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });
    await page.unroute('**/api/research/runs');

    expect(seenStartKeys.length).toBe(2);
    expect(seenStartKeys[0]).toBeTruthy();
    expect(seenStartKeys[1]).toBe(seenStartKeys[0]);
    const runsAfterIdem = (await (await fetch(`${fixture.baseUrl}/api/research/runs?limit=20`)).json()) as {
      runs: Array<{ id: string }>;
    };
    expect(runsAfterIdem.runs.length, '멱등키 재사용 실패로 중복 run이 생성됨').toBe(1);
    const completedRunBId = runsAfterIdem.runs[0].id;

    // 2. 활성 폴링 중 1회 503 일시 오류 발생 후 자동 복구 및 완료 도달 검증
    let injectedTransient503 = false;
    await page.route('**/api/research/runs/*', async route => {
      const url = new URL(route.request().url());
      if (
        route.request().method() === 'GET' &&
        /^\/api\/research\/runs\/run-[^/]+$/.test(url.pathname) &&
        !url.pathname.endsWith(completedRunBId) &&
        !injectedTransient503
      ) {
        injectedTransient503 = true;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'TRANSIENT_503', error: '일시적 조회 장애' }),
        });
        return;
      }
      await route.continue();
    });

    await page.getByLabel('결정론 시드').fill('poll-recover-99');
    await startBtn.click();
    await expect(page.getByTestId('evolution-poll-error')).toBeVisible({ timeout: 10_000 });
    // 자동 재시도로 일시 오류 배너가 해소되고 최종 완료까지 도달해야 함
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });
    await expect(page.getByTestId('evolution-poll-error')).toHaveCount(0);
    await page.unroute('**/api/research/runs/*');

    // 3. 지연된 run A pause 응답이 완료된 run B를 덮어쓰지 않고 재개 버튼을 활성화하지 않음 검증
    const delayedPauseGate = new Promise<void>(resolve => {
      releaseDelayedPause = resolve;
    });
    let pauseIntercepted = false;
    await page.route('**/api/research/runs/*/pause', async route => {
      pauseIntercepted = true;
      await delayedPauseGate;
      await route.continue();
    });

    await page.getByLabel('예산 프리셋').selectOption('deep');
    await page.getByLabel('결정론 시드').fill('race-run-a-77');
    await startBtn.click();
    await expect(page.getByTestId('evolution-run-status')).toContainText(/실행 중|대기 중/, { timeout: 10_000 });

    const pauseBtn = page.getByRole('button', { name: '일시정지', exact: true });
    await expect(pauseBtn).toBeEnabled({ timeout: 10_000 });
    await pauseBtn.click();
    await expect.poll(() => pauseIntercepted, { timeout: 5_000 }).toBe(true);

    // run A pause 응답 대기 중 완료된 run B로 전환
    await page.getByLabel('조회할 진화 라운드').selectOption(completedRunBId);
    await expect(page.getByTestId('active-run-id')).toHaveText(completedRunBId, { timeout: 10_000 });
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료');
    const resumeBtn = page.getByRole('button', { name: '재개', exact: true });
    await expect(resumeBtn).toBeDisabled();

    // 지연된 run A pause 응답 해제 → run B의 activeRun 및 재개 비활성 상태가 절대 덮어쓰이지 않아야 함
    releaseDelayedPause();
    await page.waitForTimeout(500);
    await expect(page.getByTestId('active-run-id')).toHaveText(completedRunBId);
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료');
    await expect(resumeBtn).toBeDisabled();
    await page.unroute('**/api/research/runs/*/pause');
  } finally {
    releaseDelayedPause();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});

test('시나리오 12 (R3 회귀): 지연 genomes 도착 시 미확정 시작 멱등키·페이로드 고정 · 지연 branch 응답 run B 선택/URL 보호 · 404 영구 오류 시 폴링 즉시 중지', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture({ iterationDelayMs: 260 });
  let releaseGenomes: () => void = () => {};
  let releaseDelayedBranch: () => void = () => {};
  let active404RunId = '';
  try {
    // 1. genomes가 지연 도착하기 전에 시작 클릭 + 응답 유실 → genomes 지연 도착 후 재클릭해도 동일 idempotencyKey·parentGenomeId 유지(중복 생성 0)
    let genomesReleased = false;
    const delayedGenomesGate = new Promise<void>(resolve => {
      releaseGenomes = () => {
        genomesReleased = true;
        resolve();
      };
    });

    await page.route('**/api/research/overview', async route => {
      if (!genomesReleased) {
        const resp = await route.fetch();
        const json = (await resp.json()) as Record<string, unknown>;
        await route.fulfill({
          response: resp,
          contentType: 'application/json',
          body: JSON.stringify({ ...json, topGenomes: [] }),
        });
        return;
      }
      await route.continue();
    });

    await page.route('**/api/research/genomes**', async route => {
      if (!genomesReleased) {
        await delayedGenomesGate;
      }
      await route.continue();
    });

    const seenStartPosts: Array<{ idempotencyKey?: string; parentGenomeId?: string }> = [];
    let simulatedStartLoss = false;
    await page.route('**/api/research/runs', async route => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      const rawBody = route.request().postData() ?? '{}';
      const parsed = JSON.parse(rawBody) as { idempotencyKey?: string; parentGenomeId?: string };
      seenStartPosts.push({ idempotencyKey: parsed.idempotencyKey, parentGenomeId: parsed.parentGenomeId });

      if (!simulatedStartLoss) {
        simulatedStartLoss = true;
        await fetch(route.request().url(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: rawBody,
        });
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await page.goto(`${fixture.baseUrl}/strategies?tab=evolution`);
    await waitWorkbenchReady(page);
    const parentSelect = page.getByLabel('부모 게놈');
    await expect(parentSelect).toHaveValue('');

    await page.getByLabel('예산 프리셋').selectOption('quick');
    await page.getByLabel('결정론 시드').fill('r3-late-genome-12');
    const startBtn = page.getByRole('button', { name: '진화 라운드 시작', exact: true });
    await startBtn.click();
    await expect(page.getByText(/네트워크 요청 실패/)).toBeVisible({ timeout: 10_000 });
    expect(seenStartPosts.length).toBe(1);
    expect(seenStartPosts[0].idempotencyKey).toBeTruthy();
    expect(seenStartPosts[0].parentGenomeId).toBeUndefined();

    // 미확정 시작 인텐트가 살아 있는 상태에서 genomes 지연 도착 → 부모 게놈 자동 덮어쓰기 차단 검증
    releaseGenomes();
    await expect
      .poll(async () => parentSelect.locator('option').count(), { timeout: 10_000 })
      .toBeGreaterThan(1);
    await expect(parentSelect).toHaveValue('');

    // 입력 변경 없이 재클릭 → 최초 요청과 동일한 idempotencyKey 및 parentGenomeId(undefined) 재사용
    await startBtn.click();
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });
    await page.unroute('**/api/research/runs');
    await page.unroute('**/api/research/genomes**');
    await page.unroute('**/api/research/overview');

    expect(seenStartPosts.length).toBe(2);
    expect(seenStartPosts[1].idempotencyKey).toBe(seenStartPosts[0].idempotencyKey);
    expect(seenStartPosts[1].parentGenomeId).toBeUndefined();
    const runsAfterLateGenome = (await (await fetch(`${fixture.baseUrl}/api/research/runs?limit=20`)).json()) as {
      runs: Array<{ id: string }>;
    };
    expect(runsAfterLateGenome.runs.length, '지연 genomes 도착 후 재시도에서 중복 run이 생성됨').toBe(1);
    const runBId = runsAfterLateGenome.runs[0].id;

    // 2. run A에서 스테핑 스톤 분기 대기 중 run B로 전환 → 지연 branch 응답 도착 시 run B 선택·URL·activeRun 유지 검증
    await page.getByLabel('결정론 시드').fill('r3-branch-src-a');
    await startBtn.click();
    await expect(page.getByTestId('active-run-id')).not.toHaveText(runBId, { timeout: 10_000 });
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });
    const runAId = (await page.getByTestId('active-run-id').textContent())?.trim() ?? '';
    expect(runAId).not.toBe(runBId);

    const delayedBranchGate = new Promise<void>(resolve => {
      releaseDelayedBranch = resolve;
    });
    let branchIntercepted = false;
    await page.route('**/api/research/runs/*/branch', async route => {
      branchIntercepted = true;
      await delayedBranchGate;
      await route.continue();
    });

    const branchBtn = page.getByRole('button', { name: '스테핑 스톤에서 분기', exact: true });
    await expect(branchBtn).toBeEnabled({ timeout: 10_000 });
    await branchBtn.click();
    await expect.poll(() => branchIntercepted, { timeout: 5_000 }).toBe(true);

    // 분기 응답 대기 중 run B로 전환
    const runSelector = page.getByLabel('조회할 진화 라운드');
    await runSelector.selectOption(runBId);
    await expect(page.getByTestId('active-run-id')).toHaveText(runBId, { timeout: 10_000 });
    await expect(page).toHaveURL(new RegExp(`run=${runBId}`));

    // 지연 branch 응답 해제 → 새 자식 run은 목록에 반영되되 현재 화면의 run B·URL은 절대 덮어쓰이지 않아야 함
    releaseDelayedBranch();
    await expect
      .poll(async () => runSelector.locator('option').count(), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(3);
    await page.waitForTimeout(450);
    await expect(page.getByTestId('active-run-id')).toHaveText(runBId);
    await expect(page).toHaveURL(new RegExp(`run=${runBId}`));
    await page.unroute('**/api/research/runs/*/branch');

    // 3. 활성 라운드 폴링 중 404 RUN_NOT_FOUND 영구 오류 발생 시 즉시 폴링 중지(추가 요청 0건) 및 alert 배너 표시 검증
    await page.getByLabel('예산 프리셋').selectOption('deep');
    await page.getByLabel('결정론 시드').fill('r3-perm-404-stop');
    await startBtn.click();
    await expect(page.getByTestId('evolution-run-status')).toContainText(/실행 중|대기 중/, { timeout: 10_000 });
    active404RunId = (await page.getByTestId('active-run-id').textContent())?.trim() ?? '';
    expect(active404RunId).toMatch(/^run-/);

    let perm404GetCount = 0;
    await page.route(`**/api/research/runs/${active404RunId}`, async route => {
      if (route.request().method() === 'GET') {
        perm404GetCount += 1;
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'RUN_NOT_FOUND', error: '존재하지 않는 라운드입니다.' }),
        });
        return;
      }
      await route.continue();
    });

    const pollAlert = page.getByTestId('evolution-poll-error');
    await expect(pollAlert).toBeVisible({ timeout: 10_000 });
    await expect(pollAlert).toHaveAttribute('role', 'alert');
    await expect(pollAlert).toContainText('자동 폴링 중지됨');
    await expect(pollAlert).toContainText('존재하지 않는 라운드입니다.');

    const countAtStop = perm404GetCount;
    expect(countAtStop).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(1500);
    expect(perm404GetCount, '404 RUN_NOT_FOUND 영구 오류 이후에도 폴링 재요청이 계속 발생함').toBe(countAtStop);
    await page.unroute(`**/api/research/runs/${active404RunId}`);
  } finally {
    releaseGenomes();
    releaseDelayedBranch();
    if (active404RunId) {
      await fetch(`${fixture.baseUrl}/api/research/runs/${encodeURIComponent(active404RunId)}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: '{}',
      }).catch(() => {});
    }
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});

test('시나리오 13 (R4 회귀): 언마운트된 인스턴스의 지연 branch 응답 차단 및 지연 A 응답 도착 시 후속 B 분기 멱등키 보존(중복 생성 0)', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  let releaseBranchPart1: () => void = () => {};
  let releaseBranchPart2A: () => void = () => {};
  try {
    await page.goto(`${fixture.baseUrl}/strategies?tab=evolution`);
    await waitWorkbenchReady(page);

    const startBtn = page.getByRole('button', { name: '진화 라운드 시작', exact: true });
    await page.getByLabel('예산 프리셋').selectOption('quick');

    // 기준 라운드 B, A 2건 완료
    await page.getByLabel('결정론 시드').fill('r4-run-b-01');
    await startBtn.click();
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });
    const runBId = (await page.getByTestId('active-run-id').textContent())?.trim() ?? '';
    expect(runBId).toMatch(/^run-/);

    await page.getByLabel('결정론 시드').fill('r4-run-a-02');
    await startBtn.click();
    await expect(page.getByTestId('active-run-id')).not.toHaveText(runBId, { timeout: 10_000 });
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });
    const runAId = (await page.getByTestId('active-run-id').textContent())?.trim() ?? '';
    expect(runAId).not.toBe(runBId);

    // 1. [Major 1] A 분기 보류 → 개요 탭 전환(언마운트) → 진화 랩 재진입 → B 선택 → 지연 A 분기 응답 도착 후에도 B·URL 유지 검증
    const part1Gate = new Promise<void>(resolve => {
      releaseBranchPart1 = resolve;
    });
    let part1Intercepted = false;
    await page.route(`**/api/research/runs/${runAId}/branch`, async route => {
      part1Intercepted = true;
      const resp = await route.fetch();
      await part1Gate;
      await route.fulfill({ response: resp });
    });

    const branchBtn = page.getByRole('button', { name: '스테핑 스톤에서 분기', exact: true });
    await expect(branchBtn).toBeEnabled({ timeout: 10_000 });
    await branchBtn.click();
    await expect.poll(() => part1Intercepted, { timeout: 5_000 }).toBe(true);

    // 개요 탭 전환으로 EvolutionTab 언마운트 후 진화 랩 재진입(신규 인스턴스 마운트)
    await page.getByRole('tab', { name: '개요', exact: true }).click();
    await expect(page).toHaveURL(/tab=overview/);
    await expect(page.getByTestId('active-run-id')).toHaveCount(0);

    await page.getByRole('tab', { name: '진화 랩', exact: true }).click();
    await expect(page).toHaveURL(/tab=evolution/);

    const runSelector = page.getByLabel('조회할 진화 라운드');
    await runSelector.selectOption(runBId);
    await expect(page.getByTestId('active-run-id')).toHaveText(runBId, { timeout: 10_000 });
    await expect(page).toHaveURL(new RegExp(`run=${runBId}`));

    // 언마운트된 이전 인스턴스의 지연 A 분기 응답 해제 → 새 인스턴스의 선택창·URL(run B)은 절대 덮어쓰이지 않아야 함
    releaseBranchPart1();
    await expect
      .poll(async () => runSelector.locator('option').count(), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(3);
    await page.waitForTimeout(450);
    await expect(page.getByTestId('active-run-id')).toHaveText(runBId);
    await expect(runSelector).toHaveValue(runBId);
    await expect(page).toHaveURL(new RegExp(`run=${runBId}`));
    await page.unroute(`**/api/research/runs/${runAId}/branch`);

    // Part 1 자식 라운드가 서버에서 완료될 때까지 대기(maxConcurrentRuns=1 준수)
    await expect
      .poll(
        async () => {
          const data = (await (await fetch(`${fixture.baseUrl}/api/research/runs?limit=30`)).json()) as {
            runs: Array<{ state: string }>;
          };
          return data.runs.filter(r => r.state === 'queued' || r.state === 'running').length;
        },
        { timeout: 15_000 },
      )
      .toBe(0);

    // 2. [Major 2] 동일 탭에서 A 분기 보류(keyA) → B 분기 응답 유실(keyB) → 지연 A 정상 응답(202) 도착 → B 재클릭 시 keyB 그대로 재사용(중복 생성 0)
    const runsBeforePart2 = ((await (await fetch(`${fixture.baseUrl}/api/research/runs?limit=30`)).json()) as {
      runs: Array<{ id: string }>;
    }).runs.length;

    await runSelector.selectOption(runAId);
    await expect(page.getByTestId('active-run-id')).toHaveText(runAId, { timeout: 10_000 });

    const part2AGate = new Promise<void>(resolve => {
      releaseBranchPart2A = resolve;
    });
    let part2AIntercepted = false;
    let part2AStatus = 0;
    let seenKeyA = '';
    await page.route(`**/api/research/runs/${runAId}/branch`, async route => {
      const parsed = JSON.parse(route.request().postData() ?? '{}') as { idempotencyKey?: string };
      seenKeyA = parsed.idempotencyKey ?? '';
      // 실서버에 먼저 전달해 202 정상 생성을 확보하고, 브라우저로의 응답 전달만 보류한다
      const resp = await route.fetch();
      part2AStatus = resp.status();
      part2AIntercepted = true;
      await part2AGate;
      await route.fulfill({ response: resp });
    });

    const seenRunBBranchPosts: Array<{ idempotencyKey?: string; seed?: string }> = [];
    let simulatedRunBLoss = false;
    let runBFirstServerStatus = 0;
    await page.route(`**/api/research/runs/${runBId}/branch`, async route => {
      const rawBody = route.request().postData() ?? '{}';
      const parsed = JSON.parse(rawBody) as { idempotencyKey?: string; seed?: string };
      seenRunBBranchPosts.push({ idempotencyKey: parsed.idempotencyKey, seed: parsed.seed });

      if (!simulatedRunBLoss) {
        simulatedRunBLoss = true;
        const serverResp = await fetch(route.request().url(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: rawBody,
        });
        runBFirstServerStatus = serverResp.status;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    // A 분기 보류 시작(keyA, 실서버 202 확보 및 완료 후 B 분기 진행으로 maxConcurrentRuns=1 충족)
    await expect(branchBtn).toBeEnabled({ timeout: 10_000 });
    await branchBtn.click();
    await expect.poll(() => part2AIntercepted, { timeout: 5_000 }).toBe(true);
    expect(seenKeyA).toBeTruthy();
    expect(part2AStatus).toBe(202);
    await expect
      .poll(
        async () => {
          const data = (await (await fetch(`${fixture.baseUrl}/api/research/runs?limit=30`)).json()) as {
            runs: Array<{ state: string }>;
          };
          return data.runs.filter(r => r.state === 'queued' || r.state === 'running').length;
        },
        { timeout: 15_000 },
      )
      .toBe(0);

    // 동일 탭에서 B로 전환해 분기 시도(keyB) → 서버 202 생성 후 브라우저 응답 유실
    await runSelector.selectOption(runBId);
    await expect(page.getByTestId('active-run-id')).toHaveText(runBId, { timeout: 10_000 });
    await expect(branchBtn).toBeEnabled({ timeout: 10_000 });
    await branchBtn.click();
    await expect(page.getByText(/네트워크 요청 실패/)).toBeVisible({ timeout: 10_000 });
    expect(runBFirstServerStatus).toBe(202);
    expect(seenRunBBranchPosts.length).toBe(1);
    expect(seenRunBBranchPosts[0].idempotencyKey).toBeTruthy();
    expect(seenRunBBranchPosts[0].idempotencyKey).not.toBe(seenKeyA);

    // 지연된 A 분기 정상 응답(202, keyA) 도착 → B의 pendingBranchIntentRef(keyB)를 삭제하지 않아야 함
    releaseBranchPart2A();
    await expect
      .poll(async () => runSelector.locator('option').count(), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(runsBeforePart2 + 2);
    await page.waitForTimeout(300);
    await expect(page.getByTestId('active-run-id')).toHaveText(runBId);

    // B 분기 재클릭 → 보존된 keyB·동일 seed 재사용으로 중복 자식 run 없이 기존 자식 run 복원
    await expect(branchBtn).toBeEnabled({ timeout: 10_000 });
    await branchBtn.click();
    await expect(page.getByTestId('active-run-id')).not.toHaveText(runBId, { timeout: 10_000 });
    await expect(page.getByTestId('evolution-run-status')).toContainText('완료', { timeout: 30_000 });
    await page.unroute(`**/api/research/runs/${runAId}/branch`);
    await page.unroute(`**/api/research/runs/${runBId}/branch`);

    expect(seenRunBBranchPosts.length).toBe(2);
    expect(seenRunBBranchPosts[1].idempotencyKey).toBe(seenRunBBranchPosts[0].idempotencyKey);
    expect(seenRunBBranchPosts[1].seed).toBe(seenRunBBranchPosts[0].seed);

    const runsAfterPart2 = ((await (await fetch(`${fixture.baseUrl}/api/research/runs?limit=30`)).json()) as {
      runs: Array<{ id: string }>;
    }).runs.length;
    expect(runsAfterPart2, '지연 A 분기 응답이 B의 멱등키를 삭제해 중복 분기 run이 생성됨').toBe(runsBeforePart2 + 2);
  } finally {
    releaseBranchPart1();
    releaseBranchPart2A();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});

test('시나리오 14: 개요 최상단 Playbook 가이드(7탭 ARIA 무결·신규 fetch 0건) · 원클릭 탭 이동 · 미니 바 개요 복귀 · 320px/390px 펼침 오버플로 0px 및 버튼 >= 44px', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    const overviewRequests: string[] = [];
    const reqCollector = (req: Request) => {
      const url = new URL(req.url());
      if (url.pathname.startsWith('/api/research/')) {
        overviewRequests.push(`${req.method()} ${url.pathname}`);
      }
    };
    page.on('request', reqCollector);

    await page.goto(`${fixture.baseUrl}/strategies`);
    await waitWorkbenchReady(page);
    await page.waitForTimeout(250);
    page.off('request', reqCollector);

    // 1. 8탭 ARIA 무결성 보존 + Playbook 가이드 최상단 렌더링 + 추가 네트워크 fetch 0건(기존 개요 3종 외 호출 없음)
    await expect(page.getByRole('tab')).toHaveCount(8);
    const guide = page.getByTestId('playbook-guide');
    await expect(guide).toBeVisible();
    await expect(guide.locator('[role="tab"], [role="tabpanel"]')).toHaveCount(0);
    await expect(page.getByTestId('playbook-stages-list').locator('li')).toHaveCount(5);
    await expect(page.getByTestId('playbook-observed-readiness')).toContainText('252일');
    await expect(page.getByTestId('playbook-mini-bar')).toHaveCount(0);

    const allowedOverviewPaths = new Set([
      'GET /api/research/overview',
      'GET /api/research/datasets',
      'GET /api/research/rsi-runs',
    ]);
    for (const r of overviewRequests) {
      expect(allowedOverviewPaths.has(r), `개요 탭에서 예상 외 연구 API 호출 감지: ${r}`).toBe(true);
    }

    // 2. 수동 가이드 1단계 원클릭 탭 이동 → 진화 랩 전환 + URL 동기화 + 미니 바 노출 → "작업 과정·수동 가이드 보기"로 개요 복귀
    await page.getByTestId('playbook-jump-evolution').click();
    await expect(page).toHaveURL(/tab=evolution/);
    const miniBar = page.getByTestId('playbook-mini-bar');
    await expect(miniBar).toBeVisible();
    await miniBar.getByRole('button', { name: /작업 과정·수동 가이드 보기/ }).click();
    await expect(page).toHaveURL(/tab=overview/);
    await expect(guide).toBeVisible();
    await expect(page.getByTestId('playbook-mini-bar')).toHaveCount(0);

    // 3. 390×844 및 320×568 모바일 뷰포트에서 Playbook 펼침 상태(성과 대조표·정기 자동화 CLI 포함) 가로 오버플로 0px + 주요 버튼 >= 44px
    for (const vp of [
      { label: '390x844', width: 390, height: 844 },
      { label: '320x568', width: 320, height: 568 },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`${fixture.baseUrl}/strategies`);
      await waitWorkbenchReady(page);

      const benchDetails = page.getByTestId('playbook-benchmark-details');
      const autopilotDetails = page.getByTestId('playbook-autopilot-details');
      await benchDetails.locator('summary').click();
      await autopilotDetails.locator('summary').click();
      await expect(page.getByTestId('playbook-benchmark-disclaimer')).toBeVisible();
      await expect(page.getByTestId('playbook-copy-dry-run')).toBeVisible();

      // 주요 버튼 높이 >= 44px 확인
      for (const testId of [
        'playbook-jump-evolution',
        'playbook-jump-genomes',
        'playbook-jump-guardrails',
        'playbook-jump-validation',
        'playbook-jump-arena',
        'playbook-copy-dry-run',
      ]) {
        const box = await page.getByTestId(testId).boundingBox();
        expect(box, `모바일(${vp.label}) Playbook 버튼 박스 누락: ${testId}`).not.toBeNull();
        expect(box!.height, `모바일(${vp.label}) Playbook 버튼 높이 < 44px: ${testId}`).toBeGreaterThanOrEqual(44);
      }

      const ovf = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(
        ovf.scrollWidth,
        `모바일(${vp.label}) Playbook 펼침 상태에서 가로 오버플로 발생: scrollWidth=${ovf.scrollWidth} > clientWidth=${ovf.clientWidth}`,
      ).toBeLessThanOrEqual(ovf.clientWidth);

      // 진화 랩 탭의 미니 바도 320px/390px에서 오버플로 0px + 버튼 >= 44px 확인
      await page.getByTestId('playbook-jump-evolution').click();
      const miniBtn = page.getByTestId('playbook-mini-bar').getByRole('button', { name: /작업 과정·수동 가이드 보기/ });
      await expect(miniBtn).toBeVisible();
      const miniBox = await miniBtn.boundingBox();
      expect(miniBox, `모바일(${vp.label}) 미니 바 버튼 박스 누락`).not.toBeNull();
      expect(miniBox!.height, `모바일(${vp.label}) 미니 바 버튼 높이 < 44px`).toBeGreaterThanOrEqual(44);

      const miniOvf = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(
        miniOvf.scrollWidth,
        `모바일(${vp.label}) 미니 바 가로 오버플로 발생: scrollWidth=${miniOvf.scrollWidth} > clientWidth=${miniOvf.clientWidth}`,
      ).toBeLessThanOrEqual(miniOvf.clientWidth);
    }
  } finally {
    await fixture.dispose();
  }
});

test('시나리오 15: 자동화·/paper 체결 피드백 온디맨드 조회(초기 3-GET 불변) · 정상 렌더링 · HTTP 200 state=error 및 503 오류 격리 · 320px/390px 펼침 오버플로 0px 및 버튼 >= 44px', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  try {
    let autopilotCalls = 0;
    let paperFeedbackCalls = 0;
    let feedbackMode: 'ok' | 'http503_and_empty' | 'paper_state_error' = 'ok';

    const sampleAutopilotPayload = {
      state: 'ok',
      staleAfterDays: 10,
      checkedAt: '2026-12-03T12:00:00.000Z',
      ageHours: 6,
      reason: null,
      report: {
        schemaVersion: 'research-autopilot-report/1',
        weekKey: '2026-W49',
        generatedAt: '2026-12-03T06:00:00.000Z',
        status: 'COMPLETED',
        summaryMessage: '주간 자동화 정상 완료 · 실측 일봉 252일 이상 자동 선택 · 관측 일봉 300일 (연구 252일 · 승격 756일)',
        errorCode: null,
        datasetId: 'observed-daily-local',
        datasetReason: 'AUTO_SELECTED_OBSERVED_SUFFICIENT',
        budget: 'quick',
        dryRun: false,
        exitCode: 0,
        observedReadiness: {
          tradingDays: 300,
          requiredForResearch: 252,
          requiredForPromotion: 756,
        },
        actualTrialsDelta: 12,
        nCumulativeBefore: 40,
        nCumulativeAfter: 52,
        step2SkippedReason: null,
        runIds: {
          evolution: 'run-auto-evo-49',
          guardrailInduction: 'run-auto-ind-49',
        },
        arenaId: 'arena-auto-49',
        arenaReused: false,
        finalLedgerHash: 'deadbeef12345678',
        championSummary: {
          evolutionGenomeId: '1'.repeat(64),
          guardrailGenomeId: '2'.repeat(64),
          arenaWinnerGenomeId: 'abcdef1234567890'.repeat(4),
          arenaWinnerScore: 89.12,
        },
        candidateRegistered: null,
      },
    };

    const samplePaperFeedbackPayload = {
      state: 'ok',
      reason: null,
      accountCount: 1,
      summary: {
        claimsCount: 5,
        matchedOrdersCount: 5,
        filledOrdersCount: 4,
        partialOrOpenOrdersCount: 1,
        rejectedOrCancelledOrdersCount: 0,
        totalRequestedQty: 20,
        totalFilledQty: 18,
        qtyFillRate: 0.9,
        closeOrdersCount: 5,
        closeFilledBuyCount: 2,
        closeFilledSellCount: 2,
        closeOrderFillRate: 0.8,
        unverifiedReconcileDays: 1,
        avgLimitDeviationBps: 12.5,
        limitDeviationSampleCount: 3,
        fillAmountCoverageRate: 0.75,
        realizedSlippageBps: null,
        slippageStatus: 'UNAVAILABLE_NO_DECISION_REF_PRICE',
        bGroupFrictionComparisonBps: null,
        daysObserved: 3,
        completeDays: 2,
        partialDays: 1,
        observedDailyPnlSum: 320_000,
        latestClosingEquity: 10_320_000,
        observedPeakToTroughDrawdownPct: 1.85,
        sampleFirstDay: '2026-12-01',
        sampleLastDay: '2026-12-03',
        isCashFlowAdjusted: false,
        currentPositionsCount: 2,
        lossLatchTriggeredDays: 0,
        studioBridgedCandidatesCount: 2,
        studioBridgedReflectionsCount: 3,
        studioEvidenceSymbolsCount: 2,
        recentEventCountsByType: { order_submitted: 4, daily_close: 3 },
        eventsTruncatedLimit: 200,
      },
      recentSessions: [
        {
          day: '2026-12-03',
          completeness: 'complete',
          closingEquity: 10_320_000,
          pnlAmount: 180_000,
          pnlPct: 1.78,
          ordersCount: 2,
          filledBuyCount: 1,
          filledSellCount: 1,
        },
        {
          day: '2026-12-02',
          completeness: 'partial',
          closingEquity: 10_140_000,
          pnlAmount: -50_000,
          pnlPct: -0.49,
          ordersCount: 1,
          filledBuyCount: 1,
          filledSellCount: 0,
        },
      ],
    };

    await page.route('**/api/research/autopilot-status', async route => {
      autopilotCalls += 1;
      if (feedbackMode === 'http503_and_empty') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'AUTOPILOT_READ_FAIL', error: '리포트 일시 조회 장애' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(sampleAutopilotPayload),
      });
    });

    await page.route('**/api/research/paper-feedback', async route => {
      paperFeedbackCalls += 1;
      if (feedbackMode === 'http503_and_empty') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ state: 'empty', reason: null, accountCount: 0, summary: null, recentSessions: [] }),
        });
        return;
      }
      if (feedbackMode === 'paper_state_error') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            state: 'error',
            reason: 'INCOMPLETE_WAL_SIDECAR',
            accountCount: 0,
            summary: null,
            recentSessions: [],
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(samplePaperFeedbackPayload),
      });
    });

    // 1. 초기 로드 시 autopilot-status / paper-feedback 호출 0건 (기존 3-GET 유지)
    await page.goto(`${fixture.baseUrl}/strategies`);
    await waitWorkbenchReady(page);
    await page.waitForTimeout(300);
    expect(autopilotCalls, '초기 개요 로드에서 autopilot-status가 자동 호출되었습니다').toBe(0);
    expect(paperFeedbackCalls, '초기 개요 로드에서 paper-feedback이 자동 호출되었습니다').toBe(0);
    await expect(page.getByRole('tab')).toHaveCount(8);

    // 2. 자동화·피드백 <details> 펼침 시 최초 1회 온디맨드 조회 및 렌더링 검증
    const feedbackDetails = page.getByTestId('playbook-live-feedback-details');
    await feedbackDetails.locator('summary').click();

    await expect.poll(() => autopilotCalls, { timeout: 5_000 }).toBe(1);
    await expect.poll(() => paperFeedbackCalls, { timeout: 5_000 }).toBe(1);

    const autopilotCard = page.getByTestId('playbook-autopilot-report-card');
    await expect(autopilotCard).toContainText('정상');
    await expect(autopilotCard).toContainText('2026-W49');
    await expect(autopilotCard).toContainText('300 / 252 연구 · 756 승격');
    await expect(page.getByTestId('playbook-autopilot-summary-msg')).toContainText('주간 자동화 정상 완료');
    await expect(autopilotCard).toContainText('--report-path');

    const paperCard = page.getByTestId('playbook-paper-feedback-card');
    await expect(paperCard).toContainText('완전 2일 / 부분 1일');
    await expect(paperCard).toContainText('+12.50 bps (표본 3건)');
    await expect(paperCard).toContainText('입출금 미조정');
    await expect(page.getByTestId('playbook-slippage-honest-notice')).toContainText(
      '신호 기준가 대비 슬리피지·B군 마찰 비교: 미측정(원천 결정가 미기록)',
    );
    const sessionsTable = page.getByTestId('playbook-paper-sessions-table');
    await expect(sessionsTable).toContainText('최근 2일 /paper 마감 요약 (최대 14일 집계)');
    await expect(sessionsTable).toContainText('(부분·집계 제외)');

    const checkCard = page.getByTestId('playbook-autopilot-check-card');
    await expect(checkCard).toContainText('scripts/research-autopilot.ts --dry-run');
    await expect(checkCard).not.toContainText('sync-adjusted-daily.ts');

    // 3-a. 오류 격리: autopilot-status 503 실패 시 오류 알림 표시 + paper-feedback 빈 상태 및 /paper 링크 정상 렌더링
    feedbackMode = 'http503_and_empty';
    await page.getByTestId('playbook-refresh-live-feedback').click();
    await expect(page.getByTestId('playbook-autopilot-status-error')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId('playbook-autopilot-status-error')).toContainText('리포트 일시 조회 장애');
    await expect(page.getByTestId('playbook-paper-feedback-empty')).toContainText(
      '/paper 자율 모의매매 체결 기록 없음',
    );
    await expect(page.getByTestId('playbook-go-paper-link')).toHaveAttribute('href', '/paper');

    // 3-b. HTTP 200 paperFeedback.state === 'error' → "체결 기록 없음"이 아닌 오류 경고 배너 분리 표시 검증
    feedbackMode = 'paper_state_error';
    await page.getByTestId('playbook-refresh-live-feedback').click();
    const stateErr = page.getByTestId('playbook-paper-feedback-state-error');
    await expect(stateErr).toBeVisible({ timeout: 5_000 });
    await expect(stateErr).toHaveAttribute('role', 'alert');
    await expect(stateErr).toContainText('INCOMPLETE_WAL_SIDECAR');
    await expect(page.getByTestId('playbook-paper-feedback-empty')).toHaveCount(0);

    // 4. 390×844 및 320×568 모바일 뷰포트 펼침 상태 가로 오버플로 0px + 버튼 >= 44px 검증
    feedbackMode = 'ok';
    for (const vp of [
      { label: '390x844', width: 390, height: 844 },
      { label: '320x568', width: 320, height: 568 },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`${fixture.baseUrl}/strategies`);
      await waitWorkbenchReady(page);
      await page.getByTestId('playbook-live-feedback-details').locator('summary').click();
      await expect(page.getByTestId('playbook-slippage-honest-notice')).toBeVisible({ timeout: 5_000 });
      await expect(page.getByRole('tab')).toHaveCount(8);

      for (const testId of [
        'playbook-refresh-live-feedback',
        'playbook-copy-live-dry-run',
        'playbook-copy-live-weekly-auto',
      ]) {
        const box = await page.getByTestId(testId).boundingBox();
        expect(box, `모바일(${vp.label}) 피드백/점검 버튼 박스 누락: ${testId}`).not.toBeNull();
        expect(box!.height, `모바일(${vp.label}) 버튼 높이 < 44px: ${testId}`).toBeGreaterThanOrEqual(44);
      }

      const ovf = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(
        ovf.scrollWidth,
        `모바일(${vp.label}) 피드백 펼침 상태 가로 오버플로 발생: scrollWidth=${ovf.scrollWidth} > clientWidth=${ovf.clientWidth}`,
      ).toBeLessThanOrEqual(ovf.clientWidth);
    }
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});


test('시나리오 14 (R2 m1): 수동 Ablation 계산 진행 중 탭 이탈(언마운트) 시 수동 POST 및 폴링 GET 요청의 AbortSignal 즉시 취소 검증', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  let releasePendingPost: () => void = () => {};
  let releasePendingPollGet: () => void = () => {};
  let phase: 'hold_post' | 'hold_poll_get' = 'hold_post';
  let holdPollPostReceived = false;

  try {
    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      const log: Array<{ method: string; url: string; signal: AbortSignal | null }> = [];
      (window as unknown as Record<string, unknown>).__ablationFetchLog = log;
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/api/research/ablation/')) {
          log.push({ method, url, signal: init?.signal ?? null });
        }
        return origFetch(input, init);
      };
    });

    const postGate = new Promise<void>(resolve => {
      releasePendingPost = resolve;
    });
    const pollGetGate = new Promise<void>(resolve => {
      releasePendingPollGet = resolve;
    });

    await page.route('**/api/research/ablation/*', async route => {
      const req = route.request();
      const genomeId = req.url().split('/api/research/ablation/')[1]?.split('?')[0] ?? 'unknown';
      if (req.method() === 'GET') {
        if (phase === 'hold_poll_get' && holdPollPostReceived) {
          await pollGetGate;
          await route.abort('aborted').catch(() => {});
          return;
        }
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'ABLATION_NOT_COMPUTED',
            error: 'ABLATION_NOT_COMPUTED',
            status: 'idle',
            genomeId,
            message: '미산출 상태',
          }),
        });
        return;
      }

      if (phase === 'hold_post') {
        await postGate;
        await route.abort('aborted').catch(() => {});
        return;
      }

      holdPollPostReceived = true;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'running',
          jobId: 'abl-m1-poll-job',
          genomeId,
        }),
      });
    });

    // Case A: 수동 POST가 지연 중인 상태에서 탭 이탈(언마운트) -> 수동 POST의 signal.aborted === true
    await page.goto(`${fixture.baseUrl}/strategies?tab=guardrails`);
    await waitWorkbenchReady(page);
    await expect(page.getByTestId('ablation-idle')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('ablation-compute-btn').click();

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__ablationFetchLog ?? [];
          return log.filter(entry => entry.method === 'POST').length;
        }),
      )
      .toBe(1);

    await page.getByRole('tab', { name: '개요', exact: true }).click();
    await expect(page.getByRole('tab', { name: '개요', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByTestId('ablation-running')).toHaveCount(0);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__ablationFetchLog ?? [];
          const postEntry = log.find(entry => entry.method === 'POST');
          return postEntry?.signal?.aborted ?? false;
        }),
        { timeout: 3_000, message: '탭 언마운트 시 수동 POST 요청의 AbortSignal이 즉시 취소되어야 합니다.' },
      )
      .toBe(true);
    releasePendingPost();

    // Case B: 수동 POST 202 이후 후속 폴링 GET이 지연 중인 상태에서 탭 이탈 -> 폴링 GET의 signal.aborted === true 및 후속 요청 0건
    phase = 'hold_poll_get';
    await page.getByRole('tab', { name: '가드레일 Ablation', exact: true }).click();
    await expect(page.getByTestId('ablation-idle')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('ablation-compute-btn').click();

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__ablationFetchLog ?? [];
          const lastPostIdx = log.map(entry => entry.method).lastIndexOf('POST');
          return lastPostIdx >= 0 && log.slice(lastPostIdx + 1).some(entry => entry.method === 'GET');
        }),
        { timeout: 5_000 },
      )
      .toBe(true);

    await page.getByRole('tab', { name: '개요', exact: true }).click();
    await expect(page.getByRole('tab', { name: '개요', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByTestId('ablation-running')).toHaveCount(0);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__ablationFetchLog ?? [];
          const gets = log.filter(entry => entry.method === 'GET');
          const lastGet = gets[gets.length - 1];
          return lastGet?.signal?.aborted ?? false;
        }),
        { timeout: 3_000, message: '탭 언마운트 시 후속 폴링 GET 요청의 AbortSignal이 즉시 취소되어야 합니다.' },
      )
      .toBe(true);
    const pollAbortState = await page.evaluate(() => {
      const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__ablationFetchLog ?? [];
      const gets = log.filter(entry => entry.method === 'GET');
      const lastGet = gets[gets.length - 1];
      return { totalCount: log.length, lastGetAborted: lastGet?.signal?.aborted ?? false };
    });
    expect(
      pollAbortState.lastGetAborted,
      '탭 언마운트 시 후속 폴링 GET 요청의 AbortSignal이 즉시 취소되어야 합니다.',
    ).toBe(true);

    await page.waitForTimeout(500);
    const totalAfterWait = await page.evaluate(() => {
      const log = (window as unknown as Record<string, unknown[]>).__ablationFetchLog ?? [];
      return log.length;
    });
    expect(totalAfterWait, '언마운트 이후 추가 Ablation 요청이 발생해서는 안 됩니다.').toBe(
      pollAbortState.totalCount,
    );
  } finally {
    releasePendingPost();
    releasePendingPollGet();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});

test('시나리오 15 (R2 m2): 60초 절대 마감 타이머가 응답 지연 중인 폴링 GET fetch를 즉시 abort하고 timeout 안내를 표시한다', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  let releaseHungPoll: () => void = () => {};
  let postReceived = false;

  try {
    await page.clock.install();

    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      const log: Array<{ method: string; url: string; signal: AbortSignal | null }> = [];
      (window as unknown as Record<string, unknown>).__ablationTimeoutLog = log;
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/api/research/ablation/')) {
          log.push({ method, url, signal: init?.signal ?? null });
        }
        return origFetch(input, init);
      };
    });

    const hungPollGate = new Promise<void>(resolve => {
      releaseHungPoll = resolve;
    });

    await page.route('**/api/research/ablation/*', async route => {
      const req = route.request();
      const genomeId = req.url().split('/api/research/ablation/')[1]?.split('?')[0] ?? 'unknown';
      if (req.method() === 'GET') {
        // 초기 마운트·App <Routes key={instanceId}> 리마운트 중 발행되는 POST 이전 자동 GET은 모두 404 idle 응답
        if (!postReceived) {
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({
              code: 'ABLATION_NOT_COMPUTED',
              error: 'ABLATION_NOT_COMPUTED',
              status: 'idle',
              genomeId,
              message: '미산출 상태',
            }),
          });
          return;
        }
        // POST 202 이후 폴링 GET 응답을 무기한 지연시켜 60초 절대 마감 타이머가 진행 중 fetch를 직접 abort하는지 검증
        await hungPollGate;
        await route.abort('aborted').catch(() => {});
        return;
      }

      postReceived = true;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'running',
          jobId: 'abl-m2-timeout-job',
          genomeId,
        }),
      });
    });

    await page.goto(`${fixture.baseUrl}/strategies?tab=guardrails`);
    await waitWorkbenchReady(page);
    await expect(page.getByTestId('ablation-idle')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('ablation-compute-btn').click();
    await expect(page.getByTestId('ablation-running')).toBeVisible({ timeout: 5_000 });

    // 초기 300ms 백오프 경과 후 POST 이후의 폴링 GET이 실제 발행될 때까지 대기
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__ablationTimeoutLog ?? [];
          const lastPostIdx = log.map(entry => entry.method).lastIndexOf('POST');
          return lastPostIdx >= 0 && log.slice(lastPostIdx + 1).some(entry => entry.method === 'GET');
        }),
        { timeout: 5_000 },
      )
      .toBe(true);

    // 가상 시계를 65초 전진 -> 지연 중인 폴링 GET이 즉시 abort되고 POLL_TIMEOUT 실패 안내가 표시되어야 함
    await page.clock.fastForward(65_000);

    const failedBanner = page.getByTestId('ablation-failed');
    await expect(failedBanner).toBeVisible({ timeout: 5_000 });
    await expect(failedBanner).toContainText('POLL_TIMEOUT');
    await expect(failedBanner).toContainText('60초');
    await expect(page.getByTestId('ablation-retry-btn')).toBeVisible();

    const hungGetAborted = await page.evaluate(() => {
      const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__ablationTimeoutLog ?? [];
      const gets = log.filter(entry => entry.method === 'GET');
      const lastGet = gets[gets.length - 1];
      return lastGet?.signal?.aborted ?? false;
    });
    expect(
      hungGetAborted,
      '60초 절대 마감 타이머 만료 시 응답 지연 중인 폴링 GET fetch가 즉시 abort되어야 합니다.',
    ).toBe(true);
  } finally {
    releaseHungPoll();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});


test('시나리오 16 (R3-m3-1): A 수동 계산 중 B 게놈 전환 후 늦은 A 취소 응답이 도착해도 B의 60초 마감 타이머가 보존되어 POLL_TIMEOUT이 발동한다', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  let releaseHungA: () => void = () => {};
  let releaseHungB: () => void = () => {};
  let genomeAId = '';
  let genomeBId = '';
  let postAReceived = false;

  try {
    await page.clock.install();

    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      const log: Array<{ method: string; url: string; signal: AbortSignal | null }> = [];
      (window as unknown as Record<string, unknown>).__r3GenLog = log;
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/api/research/ablation/')) {
          log.push({ method, url, signal: init?.signal ?? null });
        }
        return origFetch(input, init);
      };
    });

    const hungAGate = new Promise<void>(resolve => {
      releaseHungA = resolve;
    });
    const hungBGate = new Promise<void>(resolve => {
      releaseHungB = resolve;
    });

    await page.route('**/api/research/ablation/*', async route => {
      const req = route.request();
      const gid = decodeURIComponent(req.url().split('/api/research/ablation/')[1]?.split('?')[0] ?? '');
      if (!genomeAId) {
        genomeAId = gid;
      }

      if (gid === genomeAId) {
        if (req.method() === 'GET') {
          if (!postAReceived) {
            await route.fulfill({
              status: 404,
              contentType: 'application/json',
              body: JSON.stringify({
                code: 'ABLATION_NOT_COMPUTED',
                error: 'ABLATION_NOT_COMPUTED',
                status: 'idle',
                genomeId: gid,
                message: 'A 미산출',
              }),
            });
            return;
          }
          // POST 202 이후 A 폴링 GET 보류
          await hungAGate;
          await route.abort('aborted').catch(() => {});
          return;
        }
        postAReceived = true;
        await route.fulfill({
          status: 202,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'running', jobId: 'abl-r3-a', genomeId: gid }),
        });
        return;
      }

      // B 게놈: GET이 무기한 지연되도록 보류 (A의 늦은 finally가 B의 마감 타이머를 지우지 않아야 함)
      genomeBId = gid;
      await hungBGate;
      await route.abort('aborted').catch(() => {});
    });

    await page.goto(`${fixture.baseUrl}/strategies?tab=guardrails`);
    await waitWorkbenchReady(page);
    await expect(page.getByTestId('ablation-idle')).toBeVisible({ timeout: 10_000 });

    // A 수동 계산 시작 -> POST 이후 A 폴링 GET 진입까지 대기
    await page.getByTestId('ablation-compute-btn').click();
    await expect(page.getByTestId('ablation-running')).toBeVisible({ timeout: 5_000 });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const log = (window as unknown as Record<string, Array<{ method: string; url: string }>>).__r3GenLog ?? [];
          const lastPostIdx = log.map(e => e.method).lastIndexOf('POST');
          return lastPostIdx >= 0 && log.slice(lastPostIdx + 1).some(e => e.method === 'GET');
        }),
        { timeout: 5_000 },
      )
      .toBe(true);

    // 두 번째 게놈(B)으로 전환 -> A 취소 + B 자동 GET 발행
    const select = page.getByLabel('Ablation 대상 게놈');
    const secondValue = await select.locator('option').nth(1).getAttribute('value');
    expect(secondValue).toBeTruthy();
    await select.selectOption(secondValue!);

    await expect
      .poll(async () =>
        page.evaluate(
          (bId: string) => {
            const log = (window as unknown as Record<string, Array<{ method: string; url: string }>>).__r3GenLog ?? [];
            return log.filter(e => e.method === 'GET' && e.url.includes(bId)).length;
          },
          secondValue!,
        ),
        { timeout: 5_000 },
      )
      .toBeGreaterThanOrEqual(1);

    // A의 늦은 취소 응답 해제(A의 finally가 B의 타이머를 지워버리는 회귀 재현)
    releaseHungA();
    await page.waitForTimeout(50);

    // 가상 시계 65초 전진 -> B의 60초 마감 타이머가 보존되어 POLL_TIMEOUT이 발동해야 함
    await page.clock.fastForward(65_000);

    const failedBanner = page.getByTestId('ablation-failed');
    await expect(failedBanner).toBeVisible({ timeout: 5_000 });
    await expect(failedBanner).toContainText('POLL_TIMEOUT');
    await expect(failedBanner).toContainText('60초');

    const bAborted = await page.evaluate((bId: string) => {
      const log = (window as unknown as Record<string, Array<{ method: string; url: string; signal: AbortSignal | null }>>).__r3GenLog ?? [];
      const bGets = log.filter(e => e.method === 'GET' && e.url.includes(bId));
      const last = bGets[bGets.length - 1];
      return last?.signal?.aborted ?? false;
    }, genomeBId || secondValue!);
    expect(bAborted, '세대 전환 후 B의 마감 타이머가 유지되어 B의 지연 GET이 abort되어야 합니다.').toBe(true);
  } finally {
    releaseHungA();
    releaseHungB();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});

test('시나리오 17 (R3-m3-2): 최초 자동 GET이 65초 지연되면 60초 절대 마감 타이머가 fetch를 abort하고 POLL_TIMEOUT을 표시한다', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  let releaseInitialGet: () => void = () => {};

  try {
    await page.clock.install();

    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      const log: Array<{ method: string; url: string; signal: AbortSignal | null }> = [];
      (window as unknown as Record<string, unknown>).__r3InitGetLog = log;
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes('/api/research/ablation/')) {
          log.push({ method, url, signal: init?.signal ?? null });
        }
        return origFetch(input, init);
      };
    });

    const initGate = new Promise<void>(resolve => {
      releaseInitialGet = resolve;
    });

    await page.route('**/api/research/ablation/*', async route => {
      await initGate;
      await route.abort('aborted').catch(() => {});
    });

    await page.goto(`${fixture.baseUrl}/strategies?tab=guardrails`);
    await waitWorkbenchReady(page);

    // App <Routes key={instanceId}> 리마운트가 끝난 현재 인스턴스에서 활성(미취소) 최초 자동 GET이 발행될 때까지 대기
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__r3InitGetLog ?? [];
          return log.some(e => e.method === 'GET' && e.signal !== null && !e.signal.aborted);
        }),
        { timeout: 5_000 },
      )
      .toBe(true);

    await page.clock.fastForward(65_000);

    const failedBanner = page.getByTestId('ablation-failed');
    await expect(failedBanner).toBeVisible({ timeout: 5_000 });
    await expect(failedBanner).toContainText('POLL_TIMEOUT');
    await expect(failedBanner).toContainText('60초');
    await expect(page.getByTestId('ablation-retry-btn')).toBeVisible();

    const initAborted = await page.evaluate(() => {
      const log = (window as unknown as Record<string, Array<{ method: string; signal: AbortSignal | null }>>).__r3InitGetLog ?? [];
      const gets = log.filter(e => e.method === 'GET');
      const lastGet = gets[gets.length - 1];
      return lastGet?.signal?.aborted ?? false;
    });
    expect(initAborted, '최초 자동 GET 65초 지연 시 60초 절대 마감 타이머로 signal.aborted === true가 되어야 합니다.').toBe(true);
  } finally {
    releaseInitialGet();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});

test('시나리오 18 (AI Alpha Lab 통합 UX): 개요 탭 AI Alpha 0호출 · 탭 진입 시 loadDetailedResearch 미호출 · 시각화 4종/도움말/용어 사전/모바일 무오버플로', async ({
  page,
}) => {
  const fixture = await mountIsolatedResearchFixture();
  const aiAlphaRequests: string[] = [];
  const detailedResearchRequests: string[] = [];

  try {
    page.on('request', req => {
      const pathname = new URL(req.url()).pathname;
      if (pathname.startsWith('/api/research/ai-alpha/')) {
        aiAlphaRequests.push(pathname);
      }
      if (
        pathname === '/api/research/runs' ||
        pathname === '/api/research/genomes' ||
        pathname === '/api/research/candidates'
      ) {
        detailedResearchRequests.push(pathname);
      }
    });

    await page.route('**/api/research/ai-alpha/artifacts', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          schemaVersion: 'ai-alpha-artifacts-view/1',
          available: true,
          count: 1,
          truncated: false,
          artifacts: [
            {
              fileName: 'ai-alpha-v1-krx_stock_s-h5.artifact.json',
              verified: true,
              verificationError: null,
              schemaVersion: 'ai-alpha-v1',
              artifactId: 'abcdef0123456789abcdef0123456789',
              track: 'krx_stock_s',
              horizonDays: 5,
              trainedThroughDate: '2025-10-01',
              datasetDigest: 'digest-v2',
              featureSpecVersion: 'v1',
              featureCount: 64,
              gbdtBundles: [{ name: 'lgb', kind: 'lightgbm', treeCount: 100 }],
              ensembleComponents: [{ name: 'lgb', weight: 1 }],
              portfolioPolicy: null,
              gate1Passed: true,
              oosAuditSummary: {
                holdoutSealed: true,
                oosRankIc: 0.041,
                oosIcir: 0.39,
                oosSharpe: 1.44,
                dsrObserved: 0.95,
                cpcvPositivePathRatio: 0.8,
                stress2xNetExcessReturnPct: 5.1,
                killCriteria: { overallGate1: 'PASS' },
              },
              wfoFolds: [
                { foldId: 1, testStart: '2024-01-01', testEnd: '2024-03-31', meanIc: 0.04, icirDaily: 0.4, totalReturn: 0.08, sharpe: 1.3 },
                { foldId: 2, testStart: '2024-04-01', testEnd: '2024-06-30', meanIc: 0.02, icirDaily: 0.2, totalReturn: -0.02, sharpe: -0.2 },
                { foldId: 3, testStart: '2024-07-01', testEnd: '2024-09-30', meanIc: 0.05, icirDaily: 0.45, totalReturn: 0.11, sharpe: 1.5 },
              ],
              weekdayDispersion: null,
              cpcvPathSharpes: [1.1],
              dsrDetail: null,
            },
          ],
        }),
      });
    });

    await page.route('**/api/research/ai-alpha/head-to-head', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          schemaVersion: 'ai-alpha-head-to-head-view/1',
          available: true,
          snapshot: {
            evalFrom: '2023-02-03',
            evalTo: '2025-10-01',
            holdoutSealed: true,
            headToHead: [
              { strategyId: 'ai_s_1x', label: 'AI Alpha 5일 분할', category: 'ai', track: 'krx_stock_s', costMultiplier: 1, totalReturnPct: 33.2, maxDrawdownPct: -9.8, sharpe: 1.38 },
              { strategyId: 'human_a1b_1x', label: '인간 전략 A-1B', category: 'human', track: 'krx_stock_s', costMultiplier: 1, totalReturnPct: 19.4, maxDrawdownPct: -15.6, sharpe: 0.72 },
              { strategyId: 'ai_s_2x', label: 'AI Alpha 5일 분할', category: 'ai', track: 'krx_stock_s', costMultiplier: 2, totalReturnPct: 24.0, maxDrawdownPct: -10.9, sharpe: 1.02 },
            ],
            phaseDispersion: [
              { strategyId: 'human_a1b', label: '인간 전략 A-1B', totalReturnsByOffsetPct: [12, 24, 18, 25, 15], medianTotalReturnPct: 18, stdTotalReturnPct: 5.3, rangeTotalReturnPct: 13 },
              { strategyId: 'ai_s', label: 'AI Alpha 5일 분할', totalReturnsByOffsetPct: [33.2, 33.2, 33.2, 33.2, 33.2], medianTotalReturnPct: 33.2, stdTotalReturnPct: 0, rangeTotalReturnPct: 0 },
            ],
          },
        }),
      });
    });

    await page.route('**/api/research/ai-alpha/latest-scores', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          schemaVersion: 'ai-alpha-latest-scores-view/1',
          available: true,
          snapshot: {
            schemaVersion: 'ai-alpha-latest-scores/1',
            asOfDate: '2026-12-18',
            generatedAt: '2026-12-18T09:20:00.000Z',
            track: 'krx_stock_s',
            artifactId: 'abcdef0123456789abcdef0123456789',
            datasetDigest: 'digest-v2',
            holdoutSealed: true,
            shadowOnly: true,
            regimeProbs: [0.62, 0.28, 0.1],
            regimeLabels: ['상승/저변동', '횡보', '하락/고변동'],
            scores: [
              { rank: 1, code: '043260', name: '성호전자', track: 'krx_stock_s', alphaScore: 0.89, metaWinProb: 0.69, targetWeight: 0.11 },
              { rank: 2, code: '999999', name: null, track: 'krx_stock_s', alphaScore: 0.72, metaWinProb: 0.58, targetWeight: 0 },
            ],
            tracks: {},
          },
        }),
      });
    });

    // 1) 개요 탭 초기 로드: AI Alpha API 호출 0건
    await page.goto(`${fixture.baseUrl}/strategies`);
    await waitWorkbenchReady(page);
    expect(aiAlphaRequests).toEqual([]);

    // 2) AI Alpha Lab 탭 전환: loadDetailedResearch() 미호출 & 시각화/도움말/종목명 렌더링
    detailedResearchRequests.length = 0;
    await page.getByRole('tab', { name: 'AI Alpha Lab', exact: true }).click();
    await expect(page.getByTestId('ai-alpha-h2h-chart')).toBeVisible();
    await expect(page.getByTestId('ai-alpha-phase-chart')).toBeVisible();
    await expect(page.getByTestId('ai-alpha-allocation-chart')).toBeVisible();
    await expect(page.getByTestId('ai-alpha-wfo-chart')).toBeVisible();
    await expect(page.getByTestId('ai-alpha-wfo-win-badge')).toContainText('2/3 구간 수익');
    await expect(page.getByTestId('ai-alpha-regime-insight')).toContainText('상승/저변동 우세');
    await expect(page.getByTestId('ai-alpha-scores-table')).toContainText('성호전자 (043260)');
    await expect(page.getByTestId('ai-alpha-scores-table')).toContainText('999999');
    expect(detailedResearchRequests).toEqual([]);

    // 1× -> 2× 전환, 가이드/용어 사전 토글 및 모바일 390px/320px 가로 오버플로 0px 확인
    await page.getByTestId('ai-alpha-cost-toggle').getByRole('button', { name: '2× 스트레스' }).click();
    await expect(page.getByTestId('ai-alpha-h2h-chart')).toContainText('+24.00%');
    await page.getByTestId('ai-alpha-quick-guide-toggle').click();
    await page.getByTestId('ai-alpha-glossary-toggle').click();
    await expect(page.getByTestId('ai-alpha-glossary-body')).toContainText('No-Trade Buffer (bp)');

    for (const vp of [
      { width: 390, height: 844 },
      { width: 320, height: 568 },
    ]) {
      await page.setViewportSize(vp);
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
    }
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await fixture.dispose();
  }
});
