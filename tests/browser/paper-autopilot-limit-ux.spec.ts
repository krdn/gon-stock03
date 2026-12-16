import { test, expect, type Page } from '@playwright/test';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSnapshotSchema,
  type PaperAutopilotSnapshot,
} from '../../shared/paper-autopilot';
import { snapshot } from '../snapshot';

const FIXED_DAY = '2026-12-10';
const FIXED_ISO = '2026-12-10T01:15:00.000Z';

function buildAutopilot(overrides: Partial<PaperAutopilotSnapshot> = {}): PaperAutopilotSnapshot {
  const base: PaperAutopilotSnapshot = {
    revision: 5,
    armed: false,
    armedAt: null,
    phase: 'disarmed',
    wsMode: 'idle',
    haltReason: null,
    day: FIXED_DAY,
    calendarFresh: true,
    calendarWarning: null,
    policy: {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'live_paper',
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 4_000_000,
      dailyLossLimit: 500_000,
    },
    effectiveLimits: {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 3_000_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 4,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 996,
    },
    lossLatch: {
      day: FIXED_DAY,
      baselineEquity: 10_000_000,
      currentEquity: 10_000_000,
      drawdown: 0,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: false,
      socketOwner: null,
      subscribedCodes: [],
      reconciledAt: FIXED_ISO,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: '비활성(Disarmed) 대기 상태 · 명시적 가동 전에는 주문을 전송하지 않습니다.',
  };

  return paperAutopilotSnapshotSchema.parse({
    ...base,
    ...overrides,
    policy: { ...base.policy, ...(overrides.policy ?? {}) },
    effectiveLimits: { ...base.effectiveLimits, ...(overrides.effectiveLimits ?? {}) },
    lossLatch: { ...base.lossLatch, ...(overrides.lossLatch ?? {}) },
    session: { ...base.session, ...(overrides.session ?? {}) },
  });
}

async function mockAppRoutes(
  page: Page,
  getAutopilot: () => PaperAutopilotSnapshot | undefined,
) {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/state') {
      const base = snapshot();
      const autopilot = getAutopilot();
      return route.fulfill({
        json: {
          ...base,
          risk: {
            ...base.risk,
            maxOrder: 5_000_000,
            maxPosition: 3_000_000,
            dailyLoss: 300_000,
          },
          ...(autopilot ? { autopilot } : {}),
        },
      });
    }
    if (path === '/api/trading-settings') {
      return route.fulfill({ json: { active: null, plans: {}, canFix: true } });
    }
    if (path === '/api/kis/ledger') {
      return route.fulfill({ json: { orders: [] } });
    }
    if (path === '/api/kis/orders') {
      return route.fulfill({ json: { orders: [], brokerOrders: [] } });
    }
    return route.abort();
  });
}

test('/settings/trading 및 /settings/trading/general에 자율매매 정책 한도 요약 카드와 /paper#paper-autopilot-policy 바로가기가 렌더링되고 클릭 시 정책 폼이 자동 펼침된다', async ({
  page,
}, testInfo) => {
  const autopilot = buildAutopilot();
  await mockAppRoutes(page, () => autopilot);

  // 1) /settings/trading 허브 확인
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/settings/trading');
  const hubCard = page.getByTestId('trading-settings-autopilot-limits');
  await expect(hubCard).toBeVisible();
  await expect(hubCard).toContainText('자율 모의매매 정책 한도 (현재 r5)');
  await expect(hubCard).toContainText('실효 2,500,000원');
  await expect(hubCard).toContainText('정책 2,500,000원');
  await expect(hubCard).toContainText('실효 3,000,000원');
  await expect(hubCard).toContainText('정책 4,000,000원');
  await expect(hubCard).toContainText('실효 300,000원');
  await expect(hubCard).toContainText('정책 500,000원');
  await expect(hubCard).toContainText('KIS 모의 자동발주');
  await expect(hubCard).toContainText('실효 한도 = 전역 공통 한도와 자율 정책 중 작은 값 적용');

  const hubLink = hubCard.getByRole('link', { name: '자율매매 정책 설정 열기 ↗' });
  await expect(hubLink).toHaveAttribute('href', '/paper#paper-autopilot-policy');
  await page.screenshot({ path: testInfo.outputPath('settings-trading-hub-desktop.png'), fullPage: true });

  // 허브 바로가기 클릭 → /paper#paper-autopilot-policy 이동 및 운용 정책 설정 자동 펼침·포커스
  await hubLink.click();
  await expect(page).toHaveURL(/\/paper#paper-autopilot-policy$/);
  const policyDetails = page.locator('details#paper-autopilot-policy');
  await expect(policyDetails).toBeVisible();
  await expect(policyDetails).toHaveAttribute('open', '');
  await expect(policyDetails.locator('summary')).toBeFocused();
  await expect(policyDetails.getByLabel('1회 최대 주문금액 (원)')).toHaveValue('2500000');

  // 2) /settings/trading/general 확인 + 모바일 390x844 복귀 링크 ratio:1 및 오버플로 0px 유지
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings/trading/general?from=paper&code=069500');
  const backLink = page.getByRole('link', { name: '주문 입력으로 돌아가기' });
  await expect(backLink).toBeInViewport({ ratio: 1 });

  const generalCard = page.getByTestId('trading-settings-autopilot-limits');
  await expect(generalCard).toBeVisible();
  await expect(generalCard).toContainText('자율 모의매매 정책 한도 (현재 r5)');
  await expect(generalCard).toContainText('실효 2,500,000원');
  await expect(generalCard).toContainText('실효 한도 = 전역 공통 한도와 자율 정책 중 작은 값 적용');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath('settings-trading-general-mobile.png'), fullPage: true });

  // /settings/trading/general?from=paper&code=069500에서 바로가기 클릭 시 ?code=069500 유지 + /paper#paper-autopilot-policy 자동 펼침 (#437)
  const generalPolicyLink = generalCard.getByRole('link', { name: '자율매매 정책 설정 열기 ↗' });
  await expect(generalPolicyLink).toHaveAttribute('href', '/paper?code=069500#paper-autopilot-policy');
  await generalPolicyLink.click();
  await expect(page).toHaveURL(/\/paper\?code=069500#paper-autopilot-policy$/);
  await expect(policyDetails).toHaveAttribute('open', '');
  await expect(policyDetails.locator('summary')).toBeFocused();
  await expect(page.getByLabel('종목코드')).toHaveValue('069500');
});

test('state.autopilot이 없으면 설정 화면과 /paper HUD에 자율매매 한도 요약이 렌더링되지 않는다', async ({ page }) => {
  await mockAppRoutes(page, () => undefined);

  await page.goto('/settings/trading');
  await expect(page.getByRole('region', { name: '매매 설정 실행 준비 건전성 요약' })).toBeVisible();
  await expect(page.getByTestId('trading-settings-autopilot-limits')).toHaveCount(0);

  await page.goto('/settings/trading/general');
  await expect(page.getByLabel('주문당 수량 상한 (주)')).toBeVisible();
  await expect(page.getByTestId('trading-settings-autopilot-limits')).toHaveCount(0);

  await page.goto('/paper');
  const limitCard = page.getByLabel('한도·1회 승인 현황 카드');
  await expect(limitCard).toBeVisible();
  await expect(limitCard.getByTestId('paper-hud-autopilot-limit')).toHaveCount(0);
});

test('/paper 상단 HUD 한도 병기·정책 설정 ↗·파이프라인 ③ 버튼·hashchange 자동 펼침 및 수동 토글 보존을 검증한다', async ({
  page,
}, testInfo) => {
  let currentAutopilot = buildAutopilot({
    revision: 6,
    policy: {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'shadow',
      maxOrderAmount: 2_500_000,
    },
    effectiveLimits: {
      maxOrderAmount: 2_500_000,
      maxPositionAmount: 3_000_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 4,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 996,
    },
  });
  await mockAppRoutes(page, () => currentAutopilot);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/paper');

  // 1) 상단 HUD 카드: 전역 1회 한도 + 자율 1회 한도 병기 + 기존 한도 관리 ↗ 유지 + 정책 설정 ↗ 추가
  const limitCard = page.getByLabel('한도·1회 승인 현황 카드');
  await expect(limitCard).toContainText('1회 5,000,000원');
  await expect(limitCard.getByRole('link', { name: '한도 관리 ↗' })).toHaveAttribute('href', '/settings/trading/general');
  const autopilotHudLine = limitCard.getByTestId('paper-hud-autopilot-limit');
  await expect(autopilotHudLine).toContainText('자율 1회 2,500,000원');
  const hudPolicyLink = autopilotHudLine.getByRole('link', { name: '정책 설정 ↗' });
  await expect(hudPolicyLink).toHaveAttribute('href', '#paper-autopilot-policy');

  // 초기에는 운용 정책 설정 <details>가 접혀 있음
  const policyDetails = page.locator('details#paper-autopilot-policy');
  await expect(policyDetails).toBeVisible();
  await expect(policyDetails).not.toHaveAttribute('open', '');

  // 주문 수량 입력값 보존 검증을 위해 수량을 2로 변경해 둠
  const qtyInput = page.getByLabel('수량 (주)', { exact: true });
  await qtyInput.fill('2');

  // 2) HUD `정책 설정 ↗` 클릭 → 자동 펼침·포커스 + 입력값 유지(리마운트 없음)
  await hudPolicyLink.click();
  await expect(policyDetails).toHaveAttribute('open', '');
  await expect(policyDetails.locator('summary')).toBeFocused();
  await expect(qtyInput).toHaveValue('2');
  await page.screenshot({ path: testInfo.outputPath('paper-hud-and-policy-open-desktop.png'), fullPage: true });

  // 3) 기존 수동 토글(<summary> 클릭) 100% 보존 → 접힘
  await policyDetails.locator('summary').click();
  await expect(policyDetails).not.toHaveAttribute('open', '');

  // 4) 파이프라인 ③ `다중 전략·사이징` 카드의 `정책 설정 열기` 버튼 클릭 → 다시 펼침·포커스
  const stageBtn = page.locator('#paper-autopilot').getByRole('button', { name: '정책 설정 열기', exact: true });
  await expect(stageBtn).toBeVisible();
  await stageBtn.click();
  await expect(policyDetails).toHaveAttribute('open', '');
  await expect(policyDetails.locator('summary')).toBeFocused();

  // 5) 수동으로 다시 접은 뒤 `hashchange`로 `#paper-autopilot-policy` 진입 시 자동 펼침
  await policyDetails.locator('summary').click();
  await expect(policyDetails).not.toHaveAttribute('open', '');
  await page.evaluate(() => {
    window.location.hash = '#paper-autopilot-policy';
  });
  await expect(policyDetails).toHaveAttribute('open', '');
  await expect(policyDetails.locator('summary')).toBeFocused();

  // 6) 직접 `/paper#paper-autopilot-policy`로 모바일 콜드 진입 시 자동 펼침 + 포커스 + 가로 오버플로 0px + 44px 터치 타깃
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('about:blank');
  await page.goto('/paper#paper-autopilot-policy');
  await expect(policyDetails).toHaveAttribute('open', '');
  await expect(policyDetails.locator('summary')).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  const stageBtnRect = await stageBtn.boundingBox();
  expect(stageBtnRect).not.toBeNull();
  expect(stageBtnRect!.height).toBeGreaterThanOrEqual(44);
  expect(stageBtnRect!.width).toBeGreaterThanOrEqual(44);

  // 모바일에서 수동 접힘 후 3초 `/api/state` 폴링 응답이 React 상태·DOM·useEffect까지 실제 커밋된 뒤에도 닫힘 상태 유지 (#437 · #467 회귀 검증)
  await policyDetails.locator('summary').click();
  await expect(policyDetails).not.toHaveAttribute('open', '');
  await expect(policyDetails.locator('summary')).toContainText('리비전 r6');

  currentAutopilot = buildAutopilot({
    ...currentAutopilot,
    revision: 7,
    policy: {
      ...currentAutopilot.policy,
      maxOrderAmount: 2_600_000,
    },
    effectiveLimits: {
      ...currentAutopilot.effectiveLimits,
      maxOrderAmount: 2_600_000,
    },
  });

  await page.waitForResponse(
    res => new URL(res.url()).pathname === '/api/state' && res.status() === 200,
    { timeout: 6_000 },
  );
  // 폴링 응답의 새 스냅샷(r6 -> r7, 2,600,000원)이 React 렌더 트리까지 커밋되고 passive useEffect가 플러시된 뒤 부정 단언 검증
  await expect(policyDetails.locator('summary')).toContainText('리비전 r7', { timeout: 6_000 });
  await expect(limitCard.getByTestId('paper-hud-autopilot-limit')).toContainText('자율 1회 2,600,000원');
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  await expect(policyDetails).not.toHaveAttribute('open', '');
  await page.screenshot({ path: testInfo.outputPath('paper-limit-ux-mobile.png'), fullPage: true });
});
