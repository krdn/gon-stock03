import { expect, test } from '@playwright/test';
import {
  DEFAULT_SYNC_UNIVERSE_CODES,
  DEFAULT_SYNC_UNIVERSE_NAMES,
  type MasterInstrument,
} from '../../shared/market-data';
import { listenFixtureServer } from './e2e-port';

function buildFixtureMasters(): MasterInstrument[] {
  const etfSet = new Set(['069500', '229200', '102110', '091160', '091170', '143860']);
  const coreRows: MasterInstrument[] = DEFAULT_SYNC_UNIVERSE_CODES.map(code => ({
    code,
    isin: `KR7${code}001`,
    name: DEFAULT_SYNC_UNIVERSE_NAMES[code],
    exchange: 'KOSPI',
    kind: etfSet.has(code) ? 'etf' : 'stock',
    group: etfSet.has(code) ? 'EF' : 'ST',
    sector: etfSet.has(code) ? undefined : '전기·전자',
    tradingHalted: false,
    liquidation: false,
  }));
  return [
    ...coreRows,
    {
      code: '042700',
      isin: 'KR7042700005',
      name: '한미반도체',
      exchange: 'KOSPI',
      kind: 'stock',
      group: 'ST',
      sector: '전기·전자',
      tradingHalted: false,
      liquidation: false,
    },
  ];
}

async function mountIsolatedFixture() {
  const { Store } = await import('../../server/store.ts');
  const { makeServer } = await import('../../server/http.ts');
  const { KisClient } = await import('../../server/kis.ts');

  const store = new Store(':memory:');
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'fixture',
      collectedAt: '2026-12-16T00:00:00.000Z',
      sha256: 'a'.repeat(64),
      rows: buildFixtureMasters(),
    },
  ]);

  const server = makeServer(
    store,
    new KisClient({ key: '', secret: '', account: '', product: '' }),
    [0],
  );
  const port = await listenFixtureServer(server);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    store,
    async dispose() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    },
  };
}

test('/strategies: 전략 수정·2단계 삭제·실행 중 잠금·kis-paper 코어 28종목/KRX 마스터 검색·KIS 상태 배지·차트 해설 검증', async ({
  page,
}) => {
  const fixture = await mountIsolatedFixture();
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    let masterFetchCalls = 0;
    let failFirstMasterFetch = true;
    await page.route('**/api/data/master', async route => {
      masterFetchCalls += 1;
      if (failFirstMasterFetch) {
        failFirstMasterFetch = false;
        await route.fulfill({ status: 503, json: { error: 'transient master error' } });
        return;
      }
      await route.continue();
    });

    // 1) DEMO 화면: 레거시 ma-01 배지('DEMO 가상 전용 · KIS 미연동') 확인 + 수정 흐름(rev.1 -> rev.2) + 실행 중 수정/삭제 잠금
    await page.goto(`${fixture.baseUrl}/strategies?environment=demo`);
    const demoCard = page.locator('.studio-card').filter({
      has: page.getByRole('heading', { name: '추세를 따라가는 5·20', exact: true }),
    });
    await expect(demoCard).toBeVisible();
    await expect(demoCard.getByTestId('strategy-exec-badge-ma-01')).toHaveText(
      'DEMO 가상 전용 · KIS 미연동',
    );

    // 실행 중일 때 수정·삭제 비활성화 및 사유 안내 확인
    await demoCard.getByRole('button', { name: '전략 시작', exact: true }).click();
    await expect(demoCard.getByTestId('strategy-mutation-lock-ma-01')).toContainText(
      '실행 중인 전략은 먼저 정지한 뒤 수정·삭제할 수 있습니다.',
    );
    await expect(demoCard.getByTestId('strategy-card-edit-ma-01')).toBeDisabled();
    await expect(demoCard.getByTestId('strategy-card-delete-ma-01')).toBeDisabled();

    // 정지 후 수정 모드 전환 -> 이름·주기·수량 변경 -> 수정 저장 -> revision 2 반영
    await demoCard.getByRole('button', { name: '전략 정지', exact: true }).click();
    await expect(demoCard.getByTestId('strategy-card-edit-ma-01')).toBeEnabled();
    await demoCard.getByTestId('strategy-card-edit-ma-01').click();

    await expect(page.getByRole('heading', { name: '전략 수정', exact: true })).toBeVisible();
    await page.getByLabel('전략 이름').fill('DEMO 추세 7·25 수정본');
    await page.getByLabel('단기 평균 (봉)').fill('7');
    await page.getByLabel('장기 평균 (봉)').fill('25');
    await page.getByLabel('회당 수량 (주)').fill('3');
    await page.getByRole('button', { name: '수정 저장', exact: true }).click();

    const updatedDemoCard = page.locator('.studio-card').filter({
      has: page.getByRole('heading', { name: 'DEMO 추세 7·25 수정본', exact: true }),
    });
    await expect(updatedDemoCard).toContainText('revision 2');
    await expect(updatedDemoCard).toContainText('회당 3주');
    await expect(page.getByRole('heading', { name: '새 전략 만들기', exact: true })).toBeVisible();

    // 2) KIS 모의 화면: [Minor-1] /api/data/master 503 실패 후 상태 재확인 시 고착 없이 재조회 성공 + 성공 후 중복 재요청 0회 + [Nit-2] optgroup 분리 확인
    let failStateOnce = false;
    await page.route('**/api/state', async route => {
      if (failStateOnce) {
        await route.fulfill({ status: 503, body: 'offline' });
        return;
      }
      await route.continue();
    });

    await page.getByLabel('전략 환경').selectOption('kis-paper');
    await expect(page.getByLabel('KRX 마스터 종목 검색')).toBeVisible();
    // 1차 /api/data/master 503 실패 상태에서도 코어 28종목(정확히 28개)과 기본 시드(코어 외 1개: 247540) optgroup이 분리 제공됨
    await expect(
      page.getByLabel('대상 종목').locator('optgroup[label="코어 28종목 (기본 동기화 유니버스)"] option'),
    ).toHaveCount(28);
    await expect(
      page.getByLabel('대상 종목').locator('optgroup[label="기본 시드 종목 (코어 외)"] option'),
    ).toHaveCount(1);
    expect(masterFetchCalls).toBe(1);

    // 동일 마운트(StrategyStudio) 내에서 available 단절 -> 복구('다시 확인') 시 고착 없이 /api/data/master 재조회 후 성공하며 중복 3차 호출이 없어야 함
    failStateOnce = true;
    await expect(page.getByRole('button', { name: '다시 확인' })).toBeVisible({ timeout: 8000 });
    failStateOnce = false;
    await page.getByRole('button', { name: '다시 확인' }).click();
    await expect(page.getByText(/KRX 마스터 정상 거래\(ST\/EF\)/)).toBeVisible();
    expect(masterFetchCalls).toBe(2);

    // 코어 28종목(시드 8종 밖인 105560 KB금융) 드롭다운 직접 선택 후 확정 일봉 호환 전략 저장
    await page.getByLabel('전략 이름').fill('KIS KB금융 돈키안');
    await page.getByLabel('대상 종목').selectOption('105560');
    await page.getByRole('combobox', { name: '전략 규칙', exact: true }).selectOption('donchian_breakout');
    await page.getByRole('button', { name: '전략 저장', exact: true }).click();

    const kbCard = page.locator('.studio-card').filter({
      has: page.getByRole('heading', { name: 'KIS KB금융 돈키안', exact: true }),
    });
    await expect(kbCard).toBeVisible();
    await expect(kbCard).toContainText('KB금융 105560');
    await expect(kbCard).toContainText('KIS 전용 계약 가능 · 자율매매 별도');

    // 그래프 해설 보기 토글 정상 동작 확인
    await kbCard.getByRole('button', { name: '그래프 해설 보기' }).click();
    await expect(kbCard.locator('[data-testid^="strategy-card-visualizer-"]')).toBeVisible();
    await kbCard.getByRole('button', { name: '그래프 해설 닫기' }).click();

    // KRX 마스터 검색('한미반도체') 빠른 선택 + 윌리엄스 변동성 돌파 저장 -> '백테스트·스튜디오 검증 전용' 배지 확인
    await page.getByLabel('전략 이름').fill('KIS 한미반도체 변동성 돌파');
    await page.getByLabel('KRX 마스터 종목 검색').fill('한미반도체');
    await page
      .getByRole('group', { name: 'KRX 마스터 검색 결과 빠른 선택' })
      .getByRole('button', { name: /한미반도체/ })
      .click();
    await expect(page.getByLabel('대상 종목')).toHaveValue('042700');
    await page.getByRole('combobox', { name: '전략 규칙', exact: true }).selectOption('volatility_breakout');
    await page.getByRole('button', { name: '전략 저장', exact: true }).click();

    const hanmiCard = page.locator('.studio-card').filter({
      has: page.getByRole('heading', { name: 'KIS 한미반도체 변동성 돌파', exact: true }),
    });
    await expect(hanmiCard).toBeVisible();
    await expect(hanmiCard).toContainText('한미반도체 042700');
    await expect(hanmiCard).toContainText('백테스트·스튜디오 검증 전용');

    // 2단계 삭제 확인: 취소 시 유지 -> 삭제 확인 시 영구 제거
    await hanmiCard.getByRole('button', { name: '삭제', exact: true }).click();
    const confirmRegion = hanmiCard.getByRole('region', {
      name: 'KIS 한미반도체 변동성 돌파 삭제 확인',
    });
    await expect(confirmRegion).toBeVisible();
    await confirmRegion.getByRole('button', { name: '삭제 취소', exact: true }).click();
    await expect(confirmRegion).toHaveCount(0);
    await expect(hanmiCard).toBeVisible();

    await hanmiCard.getByRole('button', { name: '삭제', exact: true }).click();
    await hanmiCard.getByRole('button', { name: '삭제 확인', exact: true }).click();
    await expect(hanmiCard).toHaveCount(0);
  } finally {
    await fixture.dispose();
  }
});
