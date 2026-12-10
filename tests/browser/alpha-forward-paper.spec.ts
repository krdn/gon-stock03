/**
 * 모의 전진 검증 Slice 2 격리 브라우저 E2E 스펙 (`tests/browser/alpha-forward-paper.spec.ts`).
 *
 * 안전·격리 불변식:
 * - OS 동적 가용 포트(`listen(0)`)와 임시 원장 디렉터리(`mkdtempSync`)로 완전 격리된 실백엔드 서버를 기동해 검증한다.
 * - 상시 운영 서버(`4303`/`4304`), 격리 개발 고정 포트(`4323`/`4324`), 운영 원장, KIS OpenAPI 접촉 0건.
 * - 전 시나리오에서 콘솔 에러(`console.error`, `pageerror`) 0건 및 비-GET 쓰기 요청 0건을 강제 단언한다.
 */
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page, type Request } from '@playwright/test';
import { krxTradingDates } from '../../shared/krx-calendar';
import { CORPORATE_ACTION_RULE_VERSION } from '../../shared/quant/corporate-actions';
import type { ResearchDailyBar } from '../../shared/research/alpha-2024-2026-types';
import {
  bootstrapForwardPaperRun,
  stepForwardPaperDay,
  toIsoCalendarDate,
} from '../../shared/research/alpha-forward-paper-engine';
import {
  appendForwardChainRecord,
  buildSignedChainRecord,
  verifyForwardPaperChain,
} from '../../shared/research/alpha-forward-paper-ledger';
import type {
  ForwardPaperAuxEvent,
  ForwardSymbolBarBundle,
} from '../../shared/research/alpha-forward-paper-types';
import { listenFixtureServer } from './e2e-port';

function buildSyntheticBars(
  ymdDates: readonly string[],
  gen: (idx: number, ymd: string) => { open: number; close: number; tradingValue: number },
): ResearchDailyBar[] {
  return ymdDates.map((ymd, idx) => {
    const g = gen(idx, ymd);
    const volume = 500_000;
    return {
      date: ymd,
      open: g.open,
      high: Math.max(g.open, g.close) + 100,
      low: Math.max(1, Math.min(g.open, g.close) - 100),
      close: g.close,
      volume,
      tradingValue: g.tradingValue,
    };
  });
}

function makeBullTrendPrice(basePrice: number, idx: number, dailyDrift = 0.0025): number {
  const wave = idx % 2 === 0 ? 1.006 : 0.996;
  const raw = basePrice * Math.pow(1 + dailyDrift, idx) * wave;
  return Math.max(1000, Math.round(raw / 100) * 100);
}

function seedMultiDayForwardPaperLedger(ledgerDir: string): {
  comb10EquityFormatted: string;
  comb5EquityFormatted: string;
} {
  const allDatesYmd = krxTradingDates('2026-01-02', '2026-12-09');
  const evalStartIdx = 135;
  const d0 = allDatesYmd[evalStartIdx]!;
  const d1 = allDatesYmd[evalStartIdx + 1]!;
  const d2 = allDatesYmd[evalStartIdx + 2]!;
  const d3 = allDatesYmd[evalStartIdx + 3]!;

  const specs: Array<{
    code: string;
    name: string;
    instrumentKind: 'stock' | 'etf';
    startPrice: number;
    drift: number;
    tvWon: number;
  }> = [
    { code: '069500', name: 'KODEX 200', instrumentKind: 'etf', startPrice: 32_000, drift: 0.0022, tvWon: 200_000_000_000 },
    { code: '360750', name: 'TIGER 미국S&P500', instrumentKind: 'etf', startPrice: 18_000, drift: 0.0024, tvWon: 120_000_000_000 },
    { code: '411060', name: 'ACE KRX금현물', instrumentKind: 'etf', startPrice: 15_000, drift: 0.0018, tvWon: 40_000_000_000 },
    { code: '005930', name: '삼성전자', instrumentKind: 'stock', startPrice: 60_000, drift: 0.0032, tvWon: 500_000_000_000 },
    { code: '000660', name: 'SK하이닉스', instrumentKind: 'stock', startPrice: 140_000, drift: 0.0029, tvWon: 350_000_000_000 },
    { code: '035420', name: 'NAVER', instrumentKind: 'stock', startPrice: 180_000, drift: 0.0025, tvWon: 150_000_000_000 },
    { code: '005380', name: '현대차', instrumentKind: 'stock', startPrice: 210_000, drift: 0.0021, tvWon: 160_000_000_000 },
  ];

  const symbols = new Map<string, ForwardSymbolBarBundle>();
  for (const sp of specs) {
    const bars = buildSyntheticBars(allDatesYmd, (idx) => {
      const p = makeBullTrendPrice(sp.startPrice, idx, sp.drift);
      return { open: p, close: p, tradingValue: sp.tvWon };
    });
    symbols.set(sp.code, {
      code: sp.code,
      name: sp.name,
      instrumentKind: sp.instrumentKind,
      rawBars: bars,
      adjustedBars: bars,
    });
  }

  // d3에 005930 미등록 1:50 분할 급변을 주입해 CORP_ACTION_PENDING 영속 보류 배너 시나리오 구성
  const sam = symbols.get('005930')!;
  symbols.set('005930', {
    ...sam,
    rawBars: sam.rawBars.map((b) =>
      b.date >= d3
        ? {
            ...b,
            open: Math.max(100, Math.round(b.open / 50)),
            high: Math.max(100, Math.round(b.high / 50)),
            low: Math.max(100, Math.round(b.low / 50)),
            close: Math.max(100, Math.round(b.close / 50)),
          }
        : b,
    ),
  });

  const sliceAt = (uptoYmd: string): Map<string, ForwardSymbolBarBundle> => {
    const out = new Map<string, ForwardSymbolBarBundle>();
    for (const [code, b] of symbols.entries()) {
      out.set(code, {
        ...b,
        rawBars: b.rawBars.filter((x) => x.date <= uptoYmd),
        adjustedBars: b.adjustedBars.filter((x) => x.date <= uptoYmd),
      });
    }
    return out;
  };

  bootstrapForwardPaperRun({
    ledgerDir,
    runId: 'e2e-forward-paper-seeded',
    startedDate: toIsoCalendarDate(d0),
    recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
    initialSymbolsByCode: sliceAt(d0),
  });

  const distD2: ForwardPaperAuxEvent = {
    eventId: 'aux-e2e-dist-360750-d2',
    code: '360750',
    eventType: 'etf_distribution',
    announceDate: toIsoCalendarDate(d0),
    exDate: toIsoCalendarDate(d2),
    payDate: toIsoCalendarDate(d2),
    cashAmount: 220,
    verified: true,
    sourceKind: 'manual',
    sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260601000001',
    sourceDocSha256: 'c'.repeat(64),
    ruleVersion: CORPORATE_ACTION_RULE_VERSION,
  };

  stepForwardPaperDay({
    ledgerDir,
    evalDate: toIsoCalendarDate(d1),
    recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
    symbolsByCode: sliceAt(d1),
  });
  stepForwardPaperDay({
    ledgerDir,
    evalDate: toIsoCalendarDate(d2),
    recordedAtIso: `${toIsoCalendarDate(d2)}T18:15:00+09:00`,
    symbolsByCode: sliceAt(d2),
    corporateActions: { auxEvents: [distD2] },
  });
  const r3 = stepForwardPaperDay({
    ledgerDir,
    evalDate: toIsoCalendarDate(d3),
    recordedAtIso: `${toIsoCalendarDate(d3)}T21:00:00+09:00`,
    symbolsByCode: sliceAt(d3),
    corporateActions: { auxEvents: [distD2] },
    forceMissedSealHoldOnPendingDeadlineExceeded: true,
  });

  const eq10 = r3.settlementRecord!.payload.summaries10bp.find(
    (s) => s.portfolioId === 'combined_ab_50_50_pension',
  )!.equityWon;
  const eq5 = r3.settlementRecord!.payload.summaries5bp.find(
    (s) => s.portfolioId === 'combined_ab_50_50_pension',
  )!.equityWon;

  return {
    comb10EquityFormatted: `${Math.round(eq10).toLocaleString('ko-KR')}원`,
    comb5EquityFormatted: `${Math.round(eq5).toLocaleString('ko-KR')}원`,
  };
}

async function mountIsolatedForwardPaperServer(forwardPaperDir: string) {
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
    { forwardPaperDir },
  );
  const actualPort = await listenFixtureServer(server);
  return {
    baseUrl: `http://127.0.0.1:${actualPort}`,
    async dispose() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}

function attachConsoleAndWriteGuards(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const writeOrKisRequests: string[] = [];

  const onConsole = (msg: { type: () => string; text: () => string }) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  };
  const onPageError = (err: Error) => {
    pageErrors.push(err.message);
  };
  const onRequest = (req: Request) => {
    const pathname = new URL(req.url()).pathname;
    if (req.method() !== 'GET' && req.method() !== 'HEAD') {
      writeOrKisRequests.push(`${req.method()} ${pathname}`);
    } else if (pathname.startsWith('/api/kis/')) {
      writeOrKisRequests.push(`${req.method()} ${pathname}`);
    }
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('request', onRequest);

  return {
    assertClean() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('request', onRequest);
      expect(consoleErrors, `콘솔 에러 발생: ${consoleErrors.join(' | ')}`).toEqual([]);
      expect(pageErrors, `페이지 런타임 예외 발생: ${pageErrors.join(' | ')}`).toEqual([]);
      expect(
        writeOrKisRequests,
        `금지된 쓰기 또는 KIS 요청 감지: ${writeOrKisRequests.join(', ')}`,
      ).toEqual([]);
    },
  };
}

test('시나리오 1: 미초기화 원장에서 /backtest/williams?tab=forward-paper 직접 진입 시 안전 배지와 사전 등록 규칙을 표시하고 디스크 파일을 생성하지 않는다', async ({
  page,
}) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'gon-e2e-fp-empty-'));
  const uninitializedDir = join(tmpRoot, 'uninitialized-ledger');
  const fixture = await mountIsolatedForwardPaperServer(uninitializedDir);
  const guards = attachConsoleAndWriteGuards(page);
  const backgroundWilliamsRequests: string[] = [];
  const onWilliamsBgReq = (req: Request) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/api/data/daily') || pathname.startsWith('/api/data/master')) {
      backgroundWilliamsRequests.push(pathname);
    }
  };
  page.on('request', onWilliamsBgReq);

  try {
    await page.goto(`${fixture.baseUrl}/backtest/williams?tab=forward-paper`);

    const modeTablist = page.getByRole('tablist', { name: '리서치 실험 모드 선택' });
    const fpTab = modeTablist.getByRole('tab', { name: /모의 전진 검증/ });
    await expect(fpTab).toHaveAttribute('aria-selected', 'true');

    // 최상단 실거래 미연결 안전 배지 및 안내문 고정 표시 확인
    await expect(page.getByText('모의 전진 검증 · 실거래 미연결')).toBeVisible();
    await expect(
      page.getByText(
        '주문 API를 호출하지 않는 장후 그림자 원장입니다. 실거래 계좌 잔고는 변하지 않습니다.',
      ),
    ).toBeVisible();

    // [m-5] <main> 하위 <header aria-label> 금지 위반 0건(<section aria-label> region 랜드마크) 확인
    await expect(
      page.locator('main section.afp-safety-header[aria-label="모의 전진 검증 안전 경계 안내"]'),
    ).toHaveCount(1);
    await expect(page.locator('main header[aria-label]')).toHaveCount(0);

    // 미초기화 빈 화면 상태 및 사전 등록 2계좌 분리 동결 규칙 확인
    await expect(page.getByRole('heading', { name: '사전 등록 전진 검증 대기' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '사전 등록 동결 규칙' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '슬리브 A 일반계좌 대형주' })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: '슬리브 B 연금저축 상장지수펀드' }),
    ).toBeVisible();
    await expect(page.getByText('Top 4')).toBeVisible();
    await expect(page.getByText('Top 2')).toBeVisible();
    await expect(
      page.getByText('검증 일정: 6개월 중간 심사 (122거래일) · 12개월 최종 판정 (244거래일)'),
    ).toBeVisible();
    await expect(page.getByText(/\[-26\.05%p, \+33\.80%p\]/)).toBeVisible();

    // 다시 읽기 클릭 후에도 미초기화 폴더가 디스크에 생성되지 않으며 비활성 윌리엄스 탭 백그라운드 요청이 0건임을 확인
    await page.getByRole('button', { name: '원장 다시 읽기' }).click();
    await expect(page.getByText('원장 미개시')).toBeVisible();
    expect(existsSync(uninitializedDir)).toBe(false);
    expect(backgroundWilliamsRequests).toEqual([]);

    guards.assertClean();
  } finally {
    page.off('request', onWilliamsBgReq);
    await fixture.dispose();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('시나리오 2: 다일 시드 원장(보유 종목 + 기업행위 보류 경보)에서 탭 전환·URL 쿼리 동기화·10bp/5bp 토글·슬리브 A/B 표·SVG 차트·보류 배너를 콘솔 에러 0건으로 렌더링한다', async ({
  page,
}) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'gon-e2e-fp-seeded-'));
  const seededDir = join(tmpRoot, 'seeded-ledger');
  const { comb10EquityFormatted, comb5EquityFormatted } = seedMultiDayForwardPaperLedger(seededDir);
  const fixture = await mountIsolatedForwardPaperServer(seededDir);
  const guards = attachConsoleAndWriteGuards(page);

  try {
    // 1) 기본 /backtest/williams 진입 후 탭 클릭으로 모의 전진 검증 전환 및 URL ?tab=forward-paper 동기화 검증
    await page.goto(`${fixture.baseUrl}/backtest/williams`);
    const modeTablist = page.getByRole('tablist', { name: '리서치 실험 모드 선택' });
    const basicTab = modeTablist.getByRole('tab', { name: /① 기본 무조건 돌파 분석/ });
    const fpTab = modeTablist.getByRole('tab', { name: /모의 전진 검증/ });

    await expect(basicTab).toHaveAttribute('aria-selected', 'true');
    await fpTab.click();
    await expect(fpTab).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(/\?tab=forward-paper$/);

    // [m-4] 브라우저 뒤로가기(goBack)·앞으로가기(goForward) 시 탭 상태와 URL이 정확히 복원되는지 검증
    await page.goBack();
    await expect(page).toHaveURL(/\/backtest\/williams$/);
    await expect(basicTab).toHaveAttribute('aria-selected', 'true');
    await page.goForward();
    await expect(page).toHaveURL(/\?tab=forward-paper$/);
    await expect(fpTab).toHaveAttribute('aria-selected', 'true');

    // 2) 고정 안전 배지 및 미검증 기업행위 보류 경보 배너(role="alert", aria-live 충돌 속성 0건) 확인
    await expect(page.getByText('모의 전진 검증 · 실거래 미연결')).toBeVisible();
    await expect(page.locator('[role="alert"][aria-live]')).toHaveCount(0);
    const holdAlert = page.getByRole('alert').filter({ hasText: '미검증 기업행위 보류 경보' });
    await expect(holdAlert).toBeVisible();
    await expect(holdAlert).toContainText('005930 삼성전자');

    // 3) 핵심 요약 카드(3 / 244일, 합산 수익률 및 BM-3 초과수익, MDD 여유폭, 절세 효과 및 체인 무결성) 및 SVG 차트 확인
    const progressCard = page.getByRole('article', { name: '검증 진행 거래일' });
    await expect(progressCard).toContainText('3 / 244일');

    const returnCard = page.getByRole('article', { name: '2계좌 합산 누적 수익률' });
    await expect(returnCard).toContainText(comb10EquityFormatted);
    await expect(returnCard).toContainText('BM-3 대비');

    const taxCard = page.getByRole('article', { name: '절세 효과 및 무결성' });
    await expect(taxCard).toContainText('38.5% 단일 일반계좌 대비 절세');
    await expect(taxCard).toContainText('무결성 정상');

    const chartSvg = page.getByRole('img', {
      name: /10bp 기준 2계좌 합산 및 무이체 BM-3 누적 수익률 추이/,
    });
    await expect(chartSvg).toBeVisible();
    await expect(chartSvg.locator('polyline')).toHaveCount(2);

    // 4) 10bp 판정 기준 / 5bp 참고 기준 토글(클릭 및 키보드 ArrowLeft 복귀) 시 평가액·차트 즉시 전환 확인
    const tierTablist = page.getByRole('tablist', { name: '슬리피지 기준 선택' });
    const tab10 = tierTablist.getByRole('tab', { name: '10bp 판정 기준' });
    const tab5 = tierTablist.getByRole('tab', { name: '5bp 참고 기준' });
    await expect(tab10).toHaveAttribute('aria-selected', 'true');

    await tab5.click();
    await expect(tab5).toHaveAttribute('aria-selected', 'true');
    await expect(returnCard).toContainText(comb5EquityFormatted);
    await expect(
      page.getByRole('img', { name: /5bp 기준 2계좌 합산 및 무이체 BM-3 누적 수익률 추이/ }),
    ).toBeVisible();

    await tab5.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(tab10).toBeFocused();
    await expect(tab10).toHaveAttribute('aria-selected', 'true');
    await expect(returnCard).toContainText(comb10EquityFormatted);

    // 5) 슬리브 A / 슬리브 B 보유 종목 상세 표(caption + scope="col") 및 최근 정산·봉인 이력 표 확인
    const sleeveATable = page.getByRole('table', {
      name: '슬리브 A 일반계좌 비과세 대형주 보유 종목 상세',
    });
    await expect(sleeveATable).toBeVisible();
    await expect(sleeveATable).toContainText('005930 삼성전자');
    await expect(sleeveATable).toContainText('기업행위 보류');
    await expect(sleeveATable).toContainText('000660 SK하이닉스');
    await expect(sleeveATable).toContainText('정상');

    const sleeveBTable = page.getByRole('table', {
      name: '슬리브 B 연금저축 실물 1x 상장지수펀드 보유 종목 상세',
    });
    await expect(sleeveBTable).toBeVisible();
    await expect(sleeveBTable).toContainText('360750 TIGER 미국S&P500');
    await expect(sleeveBTable).toContainText('069500 KODEX 200');

    const timelineTable = page.getByRole('table', {
      name: '최근 정산 및 봉인 해시 체인 이력',
    });
    await expect(timelineTable).toBeVisible();
    await expect(timelineTable).toContainText('일일 정산 봉인');
    await expect(timelineTable).toContainText('익일 주문서 봉인');

    // 6) 모바일(390×844) 뷰포트 가로 오버플로 0px 확인
    await page.setViewportSize({ width: 390, height: 844 });
    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(hasHorizontalOverflow).toBe(false);

    // 7) 정본 JSONL 해시 변조 주입 후 다시 읽기 클릭 시 해시 체인 무결성 경보(role="alert") 표시 확인
    const chainPath = join(seededDir, 'alpha-ab-v1-chain.jsonl');
    const rawLines = readFileSync(chainPath, 'utf8').split('\n');
    rawLines[1] = rawLines[1]!.replace('"stepIndex":0', '"stepIndex":9');
    writeFileSync(chainPath, rawLines.join('\n'), 'utf8');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: '원장 다시 읽기' }).click();
    const tamperAlert = page.getByRole('alert').filter({ hasText: '해시 체인 무결성 경보' });
    await expect(tamperAlert).toBeVisible();
    await expect(page.getByText('해시 체인 경보')).toBeVisible();
    await expect(page.getByRole('heading', { name: '정본 체인 복구 안내' })).toBeVisible();
    await expect(page.getByRole('article', { name: '2계좌 합산 누적 수익률' })).toHaveCount(0);

    guards.assertClean();
  } finally {
    await fixture.dispose();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('시나리오 3 [R2 회귀 m-3 · n-2]: 단일 정산일(1일차) SVG 무결성·운영 점검 보류 배너를 표시하고, 절단 꼬리(TRUNCATED_TAIL_DETECTED) 손상 시 허위 1억 원/전액 현금 포트폴리오를 숨긴다', async ({
  page,
}) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'gon-e2e-fp-r2-edge-'));
  const edgeDir = join(tmpRoot, 'edge-ledger');

  const allDatesYmd = krxTradingDates('2026-01-02', '2026-12-09');
  const evalStartIdx = 135;
  const d0 = allDatesYmd[evalStartIdx]!;
  const d1 = allDatesYmd[evalStartIdx + 1]!;
  const symbols = new Map<string, ForwardSymbolBarBundle>();
  for (const sp of [
    { code: '069500', name: 'KODEX 200', instrumentKind: 'etf' as const, startPrice: 32_000, drift: 0.0022, tvWon: 200_000_000_000 },
    { code: '360750', name: 'TIGER 미국S&P500', instrumentKind: 'etf' as const, startPrice: 18_000, drift: 0.0024, tvWon: 120_000_000_000 },
    { code: '005930', name: '삼성전자', instrumentKind: 'stock' as const, startPrice: 60_000, drift: 0.0032, tvWon: 500_000_000_000 },
    { code: '000660', name: 'SK하이닉스', instrumentKind: 'stock' as const, startPrice: 140_000, drift: 0.0029, tvWon: 350_000_000_000 },
    { code: '035420', name: 'NAVER', instrumentKind: 'stock' as const, startPrice: 180_000, drift: 0.0025, tvWon: 150_000_000_000 },
    { code: '005380', name: '현대차', instrumentKind: 'stock' as const, startPrice: 210_000, drift: 0.0021, tvWon: 160_000_000_000 },
  ]) {
    const bars = buildSyntheticBars(allDatesYmd, (idx) => {
      const p = makeBullTrendPrice(sp.startPrice, idx, sp.drift);
      return { open: p, close: p, tradingValue: sp.tvWon };
    });
    symbols.set(sp.code, {
      code: sp.code,
      name: sp.name,
      instrumentKind: sp.instrumentKind,
      rawBars: bars,
      adjustedBars: bars,
    });
  }
  const sliceAt = (uptoYmd: string): Map<string, ForwardSymbolBarBundle> => {
    const out = new Map<string, ForwardSymbolBarBundle>();
    for (const [code, b] of symbols.entries()) {
      out.set(code, {
        ...b,
        rawBars: b.rawBars.filter((x) => x.date <= uptoYmd),
        adjustedBars: b.adjustedBars.filter((x) => x.date <= uptoYmd),
      });
    }
    return out;
  };

  const boot = bootstrapForwardPaperRun({
    ledgerDir: edgeDir,
    runId: 'e2e-forward-paper-1day-paused',
    startedDate: toIsoCalendarDate(d0),
    recordedAtIso: `${toIsoCalendarDate(d0)}T18:15:00+09:00`,
    initialSymbolsByCode: sliceAt(d0),
  });
  stepForwardPaperDay({
    ledgerDir: edgeDir,
    evalDate: toIsoCalendarDate(d1),
    recordedAtIso: `${toIsoCalendarDate(d1)}T18:15:00+09:00`,
    symbolsByCode: sliceAt(d1),
  });

  // PAUSED_OPS_INSPECTION 서명 레코드를 추가해 운영 점검 보류 상태 시드
  const currentChain = verifyForwardPaperChain(edgeDir);
  const pausedRec = buildSignedChainRecord({
    seq: currentChain.recordCount + 1,
    runId: boot.runId,
    recordType: 'PAUSED_OPS_INSPECTION',
    recordedAtIso: `${toIsoCalendarDate(d1)}T19:00:00+09:00`,
    configFreezeSha256: boot.configFreezeSha256,
    prevRecordSha256: currentChain.headSha256!,
    payload: {
      asOfDate: toIsoCalendarDate(d1),
      pauseKind: 'MISSED_SEAL_LIMIT_EXCEEDED',
      missedSealCount: 6,
      consecutiveWitnessMissing: 0,
      detail: '누적 봉인 누락 6회로 수동 운영 점검 대기',
    },
  });
  appendForwardChainRecord(boot.paths, pausedRec);

  const fixture = await mountIsolatedForwardPaperServer(edgeDir);
  const guards = attachConsoleAndWriteGuards(page);

  try {
    await page.goto(`${fixture.baseUrl}/backtest/williams?tab=forward-paper`);

    // 1) 단일 정산일(1 / 244일) SVG 차트 polyline 렌더링(NaN 0건) 및 한국어 운영 점검 보류 배너 확인
    await expect(page.getByRole('article', { name: '검증 진행 거래일' })).toContainText(
      '1 / 244일',
    );
    await expect(page.locator('.afp-safety-badge-row')).toContainText('운영 점검 보류');
    const pausedAlert = page.getByRole('alert').filter({ hasText: '운영 점검 보류 경보' });
    await expect(pausedAlert).toBeVisible();
    await expect(pausedAlert).toContainText('봉인 누락 상한 초과');
    await expect(pausedAlert).not.toContainText('MISSED_SEAL_LIMIT_EXCEEDED');

    const svg = page.getByRole('img', {
      name: /10bp 기준 2계좌 합산 및 무이체 BM-3 누적 수익률 추이/,
    });
    await expect(svg).toBeVisible();
    const polylines = svg.locator('polyline');
    await expect(polylines).toHaveCount(2);
    for (let i = 0; i < 2; i++) {
      const pts = await polylines.nth(i).getAttribute('points');
      expect(pts ?? '').not.toContain('NaN');
      expect((pts ?? '').trim().split(/\s+/).length).toBe(2);
    }

    // 2) 말단 절단 바이트(TRUNCATED_TAIL_DETECTED) 주입 후 새로고침 시 허위 100,000,000원/전액 현금 표가 숨겨지는지 확인
    appendFileSync(boot.paths.chainPath, '{"seq":999,"truncated":', 'utf8');
    await page.reload();

    await expect(
      page.getByRole('alert').filter({ hasText: '해시 체인 무결성 경보' }),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: '정본 체인 복구 안내' })).toBeVisible();
    await expect(page.getByRole('article', { name: '2계좌 합산 누적 수익률' })).toHaveCount(0);
    await expect(page.getByText('100,000,000원')).toHaveCount(0);
    await expect(page.getByText(/현재 보유 종목이 없습니다/)).toHaveCount(0);

    guards.assertClean();
  } finally {
    await fixture.dispose();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
