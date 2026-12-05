import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  alignPortfolioLegsByDate,
  allocateSignalBookBudgets,
  buildAutopilotSignalBook,
  loadConfirmedPriorBars,
  reclampSignalBook,
  type PromotedStudioCandidateInput,
} from '../server/autopilot/signal-book.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { buildMorning } from '../server/morning.ts';
import { collectNews } from '../server/morning-news.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime } from '../server/realtime.ts';
import { previousKrxTradingDay, Store } from '../server/store.ts';
import { isKrxTradingDay, isoDay } from '../shared/krx-calendar.ts';
import { addDays, masterUrl, type DailyRun, type StoredBar } from '../shared/market-data.ts';
import type { ConnectionState } from '../shared/model.ts';
import { matchesDisclosureItem, type MorningItem } from '../shared/morning.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSignalBookSchema,
  type PaperAutopilotCandidate,
  type PaperAutopilotPolicy,
  type PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import { fromLegacyStrategy } from '../shared/quant/genome.ts';
import type { StrategyGenomeV1 } from '../shared/quant/types.ts';

function makeKrxTradingBars(
  code: string,
  endDateCompact: string,
  count: number,
  options?: {
    mode?: 'uptrend_breakout' | 'flat';
    skipDates?: ReadonlySet<string>;
    basePrice?: number;
  },
): StoredBar[] {
  const mode = options?.mode ?? 'uptrend_breakout';
  const skipDates = options?.skipDates ?? new Set<string>();
  const baseStart = options?.basePrice ?? 60_000;
  const dates: string[] = [];
  let cursor = endDateCompact;
  for (let guard = 0; guard < count * 4 + 60 && dates.length < count; guard++) {
    const iso = isoDay(cursor);
    if (isKrxTradingDay(iso) && !skipDates.has(cursor)) {
      dates.push(cursor);
    }
    cursor = addDays(cursor, -1);
  }
  dates.reverse();

  return dates.map((date, idx) => {
    const isLast = idx === dates.length - 1;
    const raw =
      mode === 'uptrend_breakout'
        ? baseStart + idx * 120 + (isLast ? 2_000 : 0)
        : baseStart + ((idx % 3) - 1) * 100;
    const close = Math.round(raw / 100) * 100;
    const open = close - 200;
    const high = isLast && mode === 'uptrend_breakout' ? close + 100 : close + 200;
    const low = open - 200;
    const volume = isLast && mode === 'uptrend_breakout' ? 2_600_000 : 800_000 + (idx % 5) * 20_000;
    return {
      code,
      date,
      open,
      high,
      low,
      close,
      volume,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-01T10:00:00.000Z',
    };
  });
}

function seedMasters(
  store: Store,
  rows: Array<{ code: string; name: string; kind?: 'stock' | 'etf'; sector?: string }>,
): void {
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: masterUrl('KOSPI'),
      sha256: 'a'.repeat(64),
      collectedAt: '2026-12-02T08:00:00.000Z',
      rows: rows.map((r, idx) => ({
        code: r.code,
        isin: `KR7${r.code}${String(idx).padStart(3, '0')}`.slice(0, 12),
        name: r.name,
        exchange: 'KOSPI',
        kind: r.kind ?? 'stock',
        group: r.kind === 'etf' ? 'EF' : 'ST',
        ...(r.sector ? { sector: r.sector } : {}),
        tradingHalted: false,
        liquidation: false,
      })),
    },
  ]);
}

function createFakeKis(etfWeightsMap: Record<string, Map<string, number>> = {}): KisClient {
  return {
    etfWeights: async (code: string) => {
      const found = etfWeightsMap[code];
      if (!found) throw new Error('ETF 구성비 미확인');
      return found;
    },
  } as unknown as KisClient;
}

function makeConnection(
  options?: {
    cash?: number;
    totalEquity?: number;
    positions?: NonNullable<ConnectionState['balance']>['positions'];
  },
): ConnectionState {
  const cash = options?.cash ?? 20_000_000;
  const totalEquity = options?.totalEquity ?? 20_000_000;
  return {
    configured: true,
    mode: 'paper',
    connected: true,
    message: 'ok',
    checkStartedAt: null,
    injection: { phase: 'present', missing: [] },
    authentication: {
      phase: 'ready',
      lastSuccessAt: '2026-12-02T23:39:00.000Z',
      validUntil: '2026-12-04T00:00:00.000Z',
      retryAt: null,
      failure: null,
    },
    failure: null,
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: 'ready',
      observedAt: '2026-12-02T23:39:00.000Z',
      complete: true,
      staleAfterMs: 300_000,
      lastSuccessAt: '2026-12-02T23:39:00.000Z',
      error: null,
      pages: 1,
    },
    balance: {
      cash,
      totalEquity,
      positions: options?.positions ?? [],
    },
  };
}

function withTempStore(fn: (store: Store, dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phase1b-signal-book-'));
    const store = new Store(join(dir, 'workspace.sqlite'));
    try {
      await fn(store, dir);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

// ============================================================================
// 1-1. 신호 날짜 정합화: 최신 확정일 우선 · previousKrxTradingDay · 포트폴리오 날짜 교집합
// ============================================================================

function makeDailyRun(id: string, code: string, bars: readonly StoredBar[], startedAt: string): DailyRun {
  return {
    id,
    code,
    adjustment: 'raw',
    from: bars[0].date,
    to: bars.at(-1)!.date,
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
    startedAt,
    captureDate: bars.at(-1)!.date,
    nextDate: null,
    coverageComplete: true,
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: 'ready',
      observedAt: startedAt,
      complete: true,
      staleAfterMs: 86_400_000,
      lastSuccessAt: startedAt,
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

test(
  '1-1a. loadConfirmedPriorBars: 200봉 구 dailyRun이 60봉 최신 morningBars를 덮어쓰지 못하고 동일 최신일에서만 더 긴 시계열을 선택한다',
  withTempStore((store) => {
    // 005930: morningBars 60봉(최신 20261202) vs dailyRun 200봉(구 20261110) → 최신 60봉 우선!
    const freshMorning60 = makeKrxTradingBars('005930', '20261202', 60);
    const staleDaily200 = makeKrxTradingBars('005930', '20261110', 200);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', freshMorning60);
    store.saveDaily(makeDailyRun('run-stale-200', '005930', staleDaily200, '2026-11-11T00:00:00.000Z'), staleDaily200);

    // 000660: 동일 최신일(20261202) morningBars 60봉 vs dailyRun 150봉 → 동일 최신일이므로 150봉 선택!
    const sameDateMorning60 = makeKrxTradingBars('000660', '20261202', 60);
    const sameDateDaily150 = makeKrxTradingBars('000660', '20261202', 150);
    store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', sameDateMorning60);
    store.saveDaily(makeDailyRun('run-same-150', '000660', sameDateDaily150, '2026-12-03T00:00:00.000Z'), sameDateDaily150);

    // 035420: 구 morningBars 60봉(20261120) vs 최신 dailyRun 40봉(20261202) → 최신 40봉 선택!
    const olderMorning60 = makeKrxTradingBars('035420', '20261120', 60);
    const newerDaily40 = makeKrxTradingBars('035420', '20261202', 40);
    store.saveMorningScanSymbol('035420', '20261120', 'cal-v1', 'passed', olderMorning60);
    store.saveDaily(makeDailyRun('run-newer-40', '035420', newerDaily40, '2026-12-03T00:00:00.000Z'), newerDaily40);

    const loaded = loadConfirmedPriorBars(store, '20261203');
    assert.equal(loaded.get('005930')?.length, 60);
    assert.equal(loaded.get('005930')?.at(-1)?.date, '20261202');
    assert.equal(loaded.get('000660')?.length, 150);
    assert.equal(loaded.get('000660')?.at(-1)?.date, '20261202');
    assert.equal(loaded.get('035420')?.length, 40);
    assert.equal(loaded.get('035420')?.at(-1)?.date, '20261202');
  }),
);

test(
  '1-1b. previousKrxTradingDay 정합성: stale 종목만 제외·보류하고 정상 종목 유지, 설 연휴/2027 개장일 직전 거래일 일치 및 달력 stale Fail-Closed',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
      { code: '005380', name: '현대차', sector: '자동차' },
    ]);
    // 관심종목에 stale 종목(000660) 등록, 보유 종목에 stale 종목(035420) 배치, 005380은 유동성 전용 stale
    store.update((s) => {
      s.watchlist = ['005930', '000660'];
    });
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));
    store.saveMorningScanSymbol('000660', '20261125', 'cal-v1', 'passed', makeKrxTradingBars('000660', '20261125', 60));
    store.saveMorningScanSymbol('035420', '20261124', 'cal-v1', 'passed', makeKrxTradingBars('035420', '20261124', 60));
    store.saveMorningScanSymbol('005380', '20261120', 'cal-v1', 'passed', makeKrxTradingBars('005380', '20261120', 60));

    const book = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-test',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection({
        positions: [{ code: '035420', name: 'NAVER', qty: 5, average: 60_000, price: 62_000 }],
      }),
    });

    assert.equal(paperAutopilotSignalBookSchema.safeParse(book).success, true);
    // 정상 종목(005930)은 정상 배정 유지!
    const samsung = book.candidates.find((c) => c.code === '005930')!;
    assert.equal(samsung.vetoed, false);
    assert.ok(samsung.allocatedBudget > 0);
    // 관심종목 stale 종목(000660)은 vetoed=true, allocatedBudget=0
    const hynix = book.candidates.find((c) => c.code === '000660')!;
    assert.equal(hynix.vetoed, true);
    assert.equal(hynix.allocatedBudget, 0);
    assert.ok(hynix.vetoReasons.some((r) => r.includes('stale') && r.includes('20261202')));
    // 보유 stale 종목(035420)은 방어 구독은 유지하되 신규 진입 보류(vetoed=true, allocatedBudget=0)
    const naver = book.candidates.find((c) => c.code === '035420')!;
    assert.equal(naver.vetoed, true);
    assert.equal(naver.allocatedBudget, 0);
    assert.equal(book.subscribedCodes.includes('035420'), true);
    // 유동성 전용 stale 종목(005380)은 아예 후보 목록에서 제외
    assert.equal(book.candidates.some((c) => c.code === '005380'), false);
    // 사유 로그가 warnings에 기록됨
    assert.ok(book.warnings.some((w) => w.includes('stale') && w.includes('20261202')));

    // 설 연휴(2026-02-16~18 휴장) 직후 2026-02-19: 직전 KRX 거래일은 2026-02-13
    assert.equal(previousKrxTradingDay('2026-02-19'), '2026-02-13');
    store.saveMorningScanSymbol('005930', '20260213', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20260213', 60));
    store.saveMorningScanSymbol('000660', '20260212', 'cal-v1', 'passed', makeKrxTradingBars('000660', '20260212', 60));
    const afterLunar = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-test',
      day: '2026-02-19',
      nowMs: Date.parse('2026-02-19T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
    });
    assert.equal(afterLunar.candidates.find((c) => c.code === '005930')?.vetoed, false);
    assert.ok((afterLunar.candidates.find((c) => c.code === '005930')?.allocatedBudget ?? 0) > 0);
    assert.equal(afterLunar.candidates.find((c) => c.code === '000660')?.vetoed, true);

    // 2027-01-04 연초 개장일(2026-12-31 휴장, 2027-01-01 신정): 직전 KRX 거래일은 2026-12-30
    assert.equal(previousKrxTradingDay('2027-01-04'), '2026-12-30');
    store.saveMorningScanSymbol('005930', '20261230', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261230', 60));
    const year2027Open = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-test',
      day: '2027-01-04',
      nowMs: Date.parse('2027-01-04T08:40:00+09:00'),
      openTime: '10:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
    });
    assert.equal(year2027Open.candidates.find((c) => c.code === '005930')?.vetoed, false);

    // KRX 캘린더 자체 stale(2028-01-03 → previousKrxTradingDay === null) → Fail-Closed 전 종목 신규 진입 차단
    assert.equal(previousKrxTradingDay('2028-01-03'), null);
    const calStaleBook = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-test',
      day: '2028-01-03',
      nowMs: Date.parse('2028-01-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
    });
    assert.ok(calStaleBook.warnings.some((w) => w.includes('KRX 거래일 달력')));
    for (const c of calStaleBook.candidates) {
      assert.equal(c.vetoed, true);
      assert.equal(c.allocatedBudget, 0);
    }
  }),
);

test(
  '1-1c. 포트폴리오 레그 날짜 교집합 inner join: 중간 거래정지 결측일 정렬 및 교집합 최소 길이 미만 제외',
  withTempStore(async (store) => {
    const baseDates = makeKrxTradingBars('005930', '20261202', 35).map((b) => b.date);
    const missingForA = new Set([baseDates[5], baseDates[12], baseDates[20]]);
    const missingForB = new Set([baseDates[8], baseDates[15]]);
    const barsA = makeKrxTradingBars('005930', '20261202', 32, { skipDates: missingForA });
    const barsB = makeKrxTradingBars('000660', '20261202', 33, { skipDates: missingForB });

    const alignedOk = alignPortfolioLegsByDate(
      [
        { code: '005930', bars: barsA },
        { code: '000660', bars: barsB },
      ],
      21,
    );
    assert.equal(alignedOk.ok, true);
    if (alignedOk.ok) {
      assert.ok(alignedOk.commonDates.length >= 21);
      // 모든 인덱스의 날짜가 양 레그에서 100% 동일하고 오름차순 정렬됨
      for (let i = 0; i < alignedOk.commonDates.length; i++) {
        assert.equal(alignedOk.alignedLegs[0].bars[i].date, alignedOk.commonDates[i]);
        assert.equal(alignedOk.alignedLegs[1].bars[i].date, alignedOk.commonDates[i]);
        if (i > 0) {
          assert.ok(alignedOk.commonDates[i] > alignedOk.commonDates[i - 1]);
        }
        assert.equal(missingForA.has(alignedOk.commonDates[i]), false);
        assert.equal(missingForB.has(alignedOk.commonDates[i]), false);
      }
    }

    // 서로 교집합이 12봉뿐이어서 최소 21봉(dual_momentum lookback 20 + 1) 미만인 경우 → 제외 + 사유 반환
    const sparseDates = makeKrxTradingBars('005930', '20261202', 45).map((b) => b.date);
    const skipHalfA = new Set(sparseDates.slice(0, 33).filter((_, i) => i % 2 === 0));
    const skipHalfB = new Set(sparseDates.slice(0, 33).filter((_, i) => i % 2 === 1));
    const sparseBarsA = makeKrxTradingBars('005930', '20261202', 28, { skipDates: skipHalfA });
    const sparseBarsB = makeKrxTradingBars('000660', '20261202', 28, { skipDates: skipHalfB });
    const alignedShort = alignPortfolioLegsByDate(
      [
        { code: '005930', bars: sparseBarsA },
        { code: '000660', bars: sparseBarsB },
      ],
      21,
    );
    assert.equal(alignedShort.ok, false);
    if (!alignedShort.ok) {
      assert.ok(alignedShort.commonCount < 21);
      assert.ok(alignedShort.reason.includes('교집합 부족'));
    }

    // buildAutopilotSignalBook 통합: 포트폴리오 교집합 부족 시 해당 포트폴리오 신호만 제외되고 후보 자체는 유지
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', sparseBarsA);
    store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', sparseBarsB);

    const portfolioGenome: StrategyGenomeV1 = fromLegacyStrategy({
      code: '005930',
      rule: {
        kind: 'dual_momentum',
        assets: ['005930', '000660'],
        safeAsset: null,
        lookbackDays: 20,
        rebalanceDays: 20,
      },
      origin: 'phase1b_portfolio_test',
    });
    const promoted: PromotedStudioCandidateInput[] = [
      {
        candidateId: 'port-cand-1',
        genomeId: portfolioGenome.id,
        stage: 'candidate',
        eligible: true,
        artifactHash: 'e'.repeat(64),
        datasetSha: 'f'.repeat(64),
        genome: portfolioGenome,
      },
    ];

    const book = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-test',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
      promotedStudioCandidates: promoted,
    });
    const candA = book.candidates.find((c) => c.code === '005930')!;
    assert.equal(candA.votes.studio, 0);
    assert.equal(candA.studioEvidence, null);
    assert.ok(candA.reasons.some((r) => r.includes('교집합 부족')));
    assert.ok(book.warnings.some((w) => w.includes('교집합 부족')));
  }),
);

// ============================================================================
// 1-2. 위험공시 오탐 제거: stockCode 정확 일치 · 경계 매칭 · 2글자 일반명사/우선주 오탐 0건
// ============================================================================

test('1-2a. matchesDisclosureItem: 2글자 일반명사·동명 우선주·타종목 DART stockCode 오탐 0건 & 무코드 RSS 미탐 0건', () => {
  const cases: Array<{
    label: string;
    item: Pick<MorningItem, 'title' | 'stockCode'>;
    candidate: { code: string; name: string };
    expected: boolean;
    oldIncludes: boolean;
  }> = [
    // 2글자 일반명사 종목 오탐 제거
    {
      label: '2글자 일반명사(대상) 무코드 RSS 복합어 오탐 제거',
      item: { title: '상장폐지 대상자 지정 기준 개정 안내' },
      candidate: { code: '001680', name: '대상' },
      expected: false,
      oldIncludes: true,
    },
    {
      label: '2글자 일반명사(고려) 무코드 RSS 복합회사명 오탐 제거',
      item: { title: '[고려아연] 주권매매거래정지 안내' },
      candidate: { code: '000001', name: '고려' },
      expected: false,
      oldIncludes: true,
    },
    {
      label: '2글자 일반명사(우리) 무코드 RSS 복합회사명 오탐 제거',
      item: { title: '우리금융지주 회생절차 관련 풍문 해명' },
      candidate: { code: '000002', name: '우리' },
      expected: false,
      oldIncludes: true,
    },
    {
      label: '2글자 일반명사(대상) 타 종목 DART stockCode 불일치 비매칭',
      item: { title: '[타사] 대상 거래정지 심사 안내', stockCode: '999999' },
      candidate: { code: '001680', name: '대상' },
      expected: false,
      oldIncludes: true,
    },
    // 동명 우선주·계열사 구분
    {
      label: '삼성전자 vs 삼성전자우(무코드 RSS) 오탐 제거',
      item: { title: '삼성전자우 주권매매거래정지 안내' },
      candidate: { code: '005930', name: '삼성전자' },
      expected: false,
      oldIncludes: true,
    },
    {
      label: '삼성전자우 본인(무코드 RSS) 정상 매칭',
      item: { title: '삼성전자우 주권매매거래정지 안내' },
      candidate: { code: '005935', name: '삼성전자우' },
      expected: true,
      oldIncludes: true,
    },
    {
      label: '현대차 vs 현대차증권(무코드 RSS) 오탐 제거',
      item: { title: '현대차증권 감사의견거절 관련 해명' },
      candidate: { code: '005380', name: '현대차' },
      expected: false,
      oldIncludes: true,
    },
    {
      label: '현대차증권 본인(무코드 RSS) 정상 매칭',
      item: { title: '현대차증권 감사의견거절 관련 해명' },
      candidate: { code: '001500', name: '현대차증권' },
      expected: true,
      oldIncludes: true,
    },
    // DART stockCode 정확 일치 vs 불일치
    {
      label: 'DART stockCode 불일치 시 본사명이 제목에 단독 등장해도 비매칭',
      item: { title: '[기타법인] 삼성전자 공급사 회생절차 개시', stockCode: '123456' },
      candidate: { code: '005930', name: '삼성전자' },
      expected: false,
      oldIncludes: true,
    },
    {
      label: 'DART stockCode 일치 시 제목 표기 축약과 무관하게 정확 매칭',
      item: { title: '[삼전] 주권매매거래정지 안내', stockCode: '005930' },
      candidate: { code: '005930', name: '삼성전자' },
      expected: true,
      oldIncludes: false,
    },
    // 무코드 RSS 정상 경계 매칭(미탐 0건)
    {
      label: '무코드 RSS 공백 경계 정상 매칭',
      item: { title: '삼성전자 주권매매거래정지 안내' },
      candidate: { code: '005930', name: '삼성전자' },
      expected: true,
      oldIncludes: true,
    },
    {
      label: '무코드 RSS 대괄호·조사 경계 정상 매칭',
      item: { title: '[대상] 회생절차 개시 신청 공시' },
      candidate: { code: '001680', name: '대상' },
      expected: true,
      oldIncludes: true,
    },
    {
      label: '무코드 RSS 6자리 코드 경계 정상 매칭',
      item: { title: '종목 005930 상장폐지 실질심사 안내' },
      candidate: { code: '005930', name: '삼성전자' },
      expected: true,
      oldIncludes: false,
    },
  ];

  for (const tc of cases) {
    assert.equal(matchesDisclosureItem(tc.item, tc.candidate), tc.expected, tc.label);
    assert.equal(tc.item.title.includes(tc.candidate.name), tc.oldIncludes, `${tc.label} (legacy baseline)`);
  }
});

test(
  '1-2b. OpenDART stockCode 채움 및 buildAutopilotSignalBook·buildMorning 위험공시 오탐 제거 통합 검증',
  withTempStore(async (store) => {
    // OpenDART collectNews가 stockCode를 채우는지 검증
    const cutoff = Date.parse('2026-12-02T23:50:00Z');
    const dartCollected = await collectNews(
      cutoff,
      async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname === 'opendart.fss.or.kr') {
          return Response.json({
            status: '000',
            total_page: 1,
            list: [
              {
                rcept_no: '20261203000001',
                rcept_dt: '20261203',
                stock_code: ' 999999 ',
                corp_name: '타사',
                report_nm: '대상 거래정지 안내',
                flr_nm: '타사',
              },
            ],
          });
        }
        return new Response('<rss></rss>');
      },
      'test-key',
    );
    const dartEntry = dartCollected.news.find((n) => n.publisher === '금융감독원 DART')!;
    assert.equal(dartEntry.stockCode, '999999');

    seedMasters(store, [
      { code: '001680', name: '대상', sector: '식품' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '005935', name: '삼성전자우', sector: '반도체' },
      { code: '005380', name: '현대차', sector: '자동차' },
    ]);
    for (const code of ['001680', '005930', '005935', '005380']) {
      store.saveMorningScanSymbol(code, '20261202', 'cal-v1', 'passed', makeKrxTradingBars(code, '20261202', 60));
    }

    const disclosures: MorningItem[] = [
      dartEntry, // stockCode: '999999', 제목에 '대상 거래정지' 포함 → 001680 비매칭!
      {
        publisher: 'RSS',
        title: '삼성전자우 주권매매거래정지 안내',
        url: 'https://example.com/rss/1',
        publishedAt: '2026-12-03T08:00:00+09:00',
      },
      {
        publisher: 'RSS',
        title: '현대차증권 감사의견거절 관련 해명',
        url: 'https://example.com/rss/2',
        publishedAt: '2026-12-03T08:00:00+09:00',
      },
    ];

    const book = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-test',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
      extraDisclosures: disclosures,
    });
    assert.equal(book.candidates.find((c) => c.code === '001680')?.vetoed, false);
    assert.equal(book.candidates.find((c) => c.code === '005930')?.vetoed, false);
    assert.equal(book.candidates.find((c) => c.code === '005380')?.vetoed, false);
    assert.equal(book.candidates.find((c) => c.code === '005935')?.vetoed, true);

    // buildMorning 경로에서도 동일하게 오탐 0건 · 진양성(삼성전자우)만 매수 보류
    // (store.saveMorningScanSymbol은 현재 시각(2026-12-05)을 recordedAt으로 저장하므로 cutoff는 이후 영업일인 2026-12-07 08:40 KST 사용)
    for (const code of ['001680', '005930', '005935', '005380']) {
      store.saveMorningScanSymbol(code, '20261204', 'cal-v1', 'passed', makeKrxTradingBars(code, '20261204', 60));
    }
    const morningNow = Date.parse('2026-12-07T08:40:00+09:00');
    const morningConn: ConnectionState = {
      ...makeConnection(),
      status: {
        ...makeConnection().status,
        observedAt: new Date(morningNow - 60_000).toISOString(),
        lastSuccessAt: new Date(morningNow - 60_000).toISOString(),
      },
    };
    const report = buildMorning(store, morningConn, morningNow, disclosures, []);
    assert.equal(report.candidates.length, 4);
    assert.equal(report.gaps.some((g) => g.startsWith('대상 위험 공시')), false);
    assert.equal(report.gaps.some((g) => g.startsWith('삼성전자 위험 공시')), false);
    assert.equal(report.gaps.some((g) => g.startsWith('현대차 위험 공시')), false);
    assert.equal(report.gaps.some((g) => g.startsWith('삼성전자우 위험 공시')), true);
  }),
);

// ============================================================================
// 1-3. 양방향 reclampSignalBookForPolicy & allocateSignalBookBudgets 공통화
// ============================================================================

test(
  '1-3a. 신규 스냅샷 동치(property)·멱등성·하향→재상향 단조 복원·원본 초과 0건·업종/ETF 기초자산 합산 노출 차단',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
    ]);
    for (const code of ['005930', '000660', '035420']) {
      store.saveMorningScanSymbol(code, '20261202', 'cal-v1', 'passed', makeKrxTradingBars(code, '20261202', 60));
    }
    store.saveMorningScanSymbol(
      '069500',
      '20261202',
      'cal-v1',
      'passed',
      makeKrxTradingBars('069500', '20261202', 60, { basePrice: 12_000 }),
    );

    // 보유 ETF 069500 평가액 2,000,000원: 005930(40%=800k, 반도체) + 000660(30%=600k, 반도체) + 035420(30%=600k, 인터넷)
    // → 초기 반도체 업종 합산 노출 1,400,000원, 인터넷 600,000원!
    const etfWeights = {
      '069500': new Map([
        ['005930', 0.4],
        ['000660', 0.3],
        ['035420', 0.3],
      ]),
    };
    const basePolicy: PaperAutopilotPolicy = {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      maxPositionAmount: 2_000_000,
      maxOrderAmount: 1_000_000,
      maxPositions: 5,
      minCashReservePct: 15,
    };
    const conn = makeConnection({
      cash: 15_000_000,
      totalEquity: 17_000_000,
      positions: [{ code: '069500', name: 'KODEX 200', qty: 100, average: 20_000, price: 20_000 }],
    });

    const book = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(etfWeights),
      account: 'acc-test',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: basePolicy,
      connection: conn,
    });

    assert.equal(paperAutopilotSignalBookSchema.safeParse(book).success, true);
    assert.deepEqual(book.etfBaskets, {
      '069500': { '000660': 0.3, '005930': 0.4, '035420': 0.3 },
    });
    assert.equal(book.unvaluedHeldEtf, false);

    // 보유 ETF 069500(평가액 2,000,000원)이 반도체 1,400,000원 + 인터넷 600,000원을 선점:
    // - 069500(held)의 반도체 잔여 한도 = floor((2,000,000 - 1,400,000) / 0.7) = 857,142원
    // - 신규 후보 정렬(코드 오름차순): 000660(반도체)이 잔여 한도 600,000원 전액 배정
    // - 후속 신규 후보 005930(반도체)은 000660 배정으로 반도체 업종 2,000,000원이 포화되어 0원 차단!
    // - 신규 후보 035420(인터넷)은 잔여 한도 1,400,000원 → maxOrderAmount 1,000,000원 배정!
    const heldEtfCand = book.candidates.find((c) => c.code === '069500')!;
    const semi1 = book.candidates.find((c) => c.code === '000660')!;
    const semi2 = book.candidates.find((c) => c.code === '005930')!;
    const internet = book.candidates.find((c) => c.code === '035420')!;
    assert.equal(heldEtfCand.exposureRoom, 857_142);
    assert.equal(semi1.exposureRoom, 600_000);
    assert.equal(semi1.allocatedBudget, 600_000);
    assert.equal(semi1.originalAllocatedBudget, 600_000);
    assert.equal(semi2.exposureRoom, 0);
    assert.equal(semi2.allocatedBudget, 0);
    assert.equal(semi2.originalAllocatedBudget, 0);
    assert.equal(internet.exposureRoom, 1_400_000);
    assert.equal(internet.allocatedBudget, 1_000_000);
    assert.equal(internet.originalAllocatedBudget, 1_000_000);

    const risk = store.read().risk;
    const holdings = [{ code: '069500', value: 2_000_000, kind: 'etf' as const }];
    const sectorMap: Record<string, string> = {
      '069500': '지수',
      '005930': '반도체',
      '000660': '반도체',
      '035420': '인터넷',
    };
    const resolveSector = (c: string) => sectorMap[c];

    // 1) Property 검증: 다양한 정책에서 reclamp(book, policy) === allocate(snapshot, policy)
    const policies: PaperAutopilotPolicy[] = [
      { ...basePolicy, maxOrderAmount: 200_000, maxPositionAmount: 1_500_000 },
      { ...basePolicy, maxOrderAmount: 500_000, maxPositionAmount: 1_800_000 },
      basePolicy,
      { ...basePolicy, maxOrderAmount: 5_000_000, maxPositionAmount: 10_000_000 },
    ];
    for (const p of policies) {
      const reclamped = reclampSignalBook(book, {
        policy: p,
        risk,
        holdings,
        totalEquity: 17_000_000,
        availableCash: 15_000_000,
        resolveSector,
      });
      const directAlloc = allocateSignalBookBudgets({
        candidates: book.candidates,
        policy: p,
        risk,
        cautiousMacro: book.cautiousMacro,
        holdings,
        etfBaskets: book.etfBaskets!,
        unvaluedHeldEtf: book.unvaluedHeldEtf!,
        resolveSector,
        totalEquity: 17_000_000,
        availableCash: 15_000_000,
        capByOriginalBudget: true,
        downwardOnly: false,
      });
      assert.deepEqual(
        reclamped.candidates.map((c) => ({ exposureRoom: c.exposureRoom, allocatedBudget: c.allocatedBudget })),
        directAlloc,
      );

      // 2) 멱등성: reclamp(reclamp(book, p), p) === reclamp(book, p)
      const reclampedTwice = reclampSignalBook(reclamped, {
        policy: p,
        risk,
        holdings,
        totalEquity: 17_000_000,
        availableCash: 15_000_000,
        resolveSector,
      });
      assert.deepEqual(reclampedTwice, reclamped);

      // 3) 원본 배정 예산 초과 0건
      for (const c of reclamped.candidates) {
        assert.ok(
          c.allocatedBudget <= (c.originalAllocatedBudget ?? 0),
          `${c.code} allocatedBudget(${c.allocatedBudget}) exceeded originalAllocatedBudget(${c.originalAllocatedBudget})`,
        );
      }
    }

    // 4) 정책 한도 하향 → 중간 재상향 → 원본 초과 상향 시 완화 방향 단조 복원 검증
    const tightBook = reclampSignalBook(book, {
      policy: { ...basePolicy, maxOrderAmount: 250_000, maxPositionAmount: 1_550_000 },
      risk,
      holdings,
      totalEquity: 17_000_000,
      availableCash: 15_000_000,
      resolveSector,
    });
    const midBook = reclampSignalBook(tightBook, {
      policy: { ...basePolicy, maxOrderAmount: 600_000, maxPositionAmount: 1_800_000 },
      risk,
      holdings,
      totalEquity: 17_000_000,
      availableCash: 15_000_000,
      resolveSector,
    });
    const looseBook = reclampSignalBook(midBook, {
      policy: { ...basePolicy, maxOrderAmount: 5_000_000, maxPositionAmount: 10_000_000 },
      risk,
      holdings,
      totalEquity: 17_000_000,
      availableCash: 15_000_000,
      resolveSector,
    });
    for (const code of ['000660', '035420']) {
      const bTight = tightBook.candidates.find((c) => c.code === code)!.allocatedBudget;
      const bMid = midBook.candidates.find((c) => c.code === code)!.allocatedBudget;
      const bLoose = looseBook.candidates.find((c) => c.code === code)!.allocatedBudget;
      const bOrig = book.candidates.find((c) => c.code === code)!.originalAllocatedBudget!;
      assert.ok(bTight < bMid && bMid < bLoose && bLoose === bOrig, `${code}: ${bTight} < ${bMid} < ${bLoose} === ${bOrig}`);
    }

    // 5) Fail-Closed 규칙 (c): unvaluedHeldEtf=true 또는 스냅샷 누락 보유 ETF → 전면 차단(0원)
    const unvaluedBook = reclampSignalBook(
      { ...book, unvaluedHeldEtf: true },
      {
        policy: basePolicy,
        risk,
        holdings,
        totalEquity: 17_000_000,
        availableCash: 15_000_000,
        resolveSector,
      },
    );
    for (const c of unvaluedBook.candidates) {
      assert.equal(c.exposureRoom, 0);
      assert.equal(c.allocatedBudget, 0);
    }

    const missingHeldEtfBook = reclampSignalBook(book, {
      policy: basePolicy,
      risk,
      holdings: [...holdings, { code: '122630', value: 500_000, kind: 'etf' }],
      totalEquity: 17_000_000,
      availableCash: 15_000_000,
      resolveSector,
    });
    for (const c of missingHeldEtfBook.candidates) {
      assert.equal(c.exposureRoom, 0);
      assert.equal(c.allocatedBudget, 0);
    }
  }),
);

test('1-3b. 구 스냅샷(optional 필드 없음)은 하향 클램프만 허용하고 상향 복원은 보류한다(Fail-Closed 규칙 a)', () => {
  const makeLegacyCandidate = (
    code: string,
    sector: string,
    exposureRoom: number,
    allocatedBudget: number,
  ): PaperAutopilotCandidate => ({
    code,
    name: `종목${code}`,
    kind: 'stock',
    sector,
    heldQty: 0,
    asOfDate: '20261202',
    lastClose: 50_000,
    entryTriggerPrice: 49_250,
    breakoutOnly: false,
    stopPrice: 48_250,
    takeProfitPrice: 54_000,
    chandelierStop: null,
    atrValue: 1_000,
    relativeVolume: 1.5,
    votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
    studioEvidence: null,
    vetoed: false,
    vetoReasons: [],
    allocatedBudget,
    exposureRoom,
    subscribed: true,
    sources: ['watchlist'],
    reasons: [],
  });

  // etfBaskets / unvaluedHeldEtf / originalAllocatedBudget가 전혀 없는 구 스냅샷
  const legacyBook: PaperAutopilotSignalBook = {
    day: '2026-12-03',
    inputsHash: 'a'.repeat(64),
    generatedAt: '2026-12-03T00:00:00.000Z',
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: ['005930', '000660'],
    candidates: [
      makeLegacyCandidate('005930', '반도체', 2_500_000, 1_000_000),
      makeLegacyCandidate('000660', '반도체', 1_500_000, 1_000_000),
    ],
    warnings: [],
  };
  assert.equal(paperAutopilotSignalBookSchema.safeParse(legacyBook).success, true);

  const risk = { maxOrder: 10_000_000, maxPosition: 10_000_000 };
  // 1) 하향 클램프: maxPositionAmount 900,000원, maxOrderAmount 600,000원 → 반도체 합산 900k 초과 차단!
  const tightened = reclampSignalBook(legacyBook, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 900_000, maxOrderAmount: 600_000 },
    risk,
    holdings: [],
    totalEquity: 20_000_000,
    availableCash: 20_000_000,
  });
  assert.equal(tightened.candidates[0].exposureRoom, 900_000);
  assert.equal(tightened.candidates[0].allocatedBudget, 600_000);
  assert.equal(tightened.candidates[1].exposureRoom, 300_000);
  assert.equal(tightened.candidates[1].allocatedBudget, 300_000);

  // 2) 상향 시도: maxPositionAmount 5,000,000원, maxOrderAmount 5,000,000원 → 구 스냅샷이므로 상향 복원 보류!
  const attemptedRaise = reclampSignalBook(tightened, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 5_000_000, maxOrderAmount: 5_000_000 },
    risk,
    holdings: [],
    totalEquity: 20_000_000,
    availableCash: 20_000_000,
  });
  assert.deepEqual(attemptedRaise, tightened);
});

test(
  '1-3c. PaperAutopilotService: updatePolicy 및 onRiskUpdated 양방향 재클램프 + 업종 합산 노출 차감 통합 검증',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T08:40:00+09:00');
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));
    store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('000660', '20261202', 60));

    const kis = new KisClient(
      {
        key: 'PS_TEST_APP_KEY_1234567890',
        secret: 'PS_TEST_APP_SECRET_1234567890',
        account: '50123456',
        product: '01',
      },
      async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith('/oauth2/tokenP')) {
          return Response.json({
            access_token: 'tok-test',
            expires_in: 86400,
            access_token_token_expired: '2026-12-04 00:00:00',
          });
        }
        if (url.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '20000000', tot_evlu_amt: '20000000', prvs_rcdl_excc_amt: '20000000' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    const conn = await kis.balance(true);
    const paper = new PaperBroker(store, kis);
    const realtime = new Realtime(store, paper, undefined, undefined, () => nowMs);
    const market = new MarketData(store, kis, fetch, () => false);
    const sync = new MarketDataSync(store, kis, market, () => false);
    const autopilot = new PaperAutopilot({
      store,
      kis,
      paper,
      realtime,
      sync,
      dedicatedRun: false,
      now: () => nowMs,
    });

    try {
      const account = kis.accountFingerprint();
      const initialBook = await buildAutopilotSignalBook({
        store,
        kis,
        account,
        day: '2026-12-03',
        nowMs,
        openTime: '09:00',
        policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
        connection: conn,
      });
      store.saveAutopilotSignalBook(
        account,
        '2026-12-03',
        initialBook.inputsHash,
        initialBook,
        new Date(nowMs).toISOString(),
      );

      // 정책 하향: maxPositionAmount = 1,200,000, maxOrderAmount = 900,000 → 반도체 1번 900k, 2번 300k
      const rev1 = autopilot.snapshot().revision;
      const snapTight = autopilot.updatePolicy({
        expectedRevision: rev1,
        policy: { maxPositionAmount: 1_200_000, maxOrderAmount: 900_000 },
      });
      const tightBudgets = snapTight.signalBook!.candidates.map((c) => c.allocatedBudget);
      assert.deepEqual(tightBudgets, [900_000, 300_000]);

      // 정책 재상향(원본 초과): maxPositionAmount = 5,000,000, maxOrderAmount = 5,000,000 → 원본 1,000k씩 복원(초과 0건)
      const rev2 = snapTight.revision;
      const snapRestored = autopilot.updatePolicy({
        expectedRevision: rev2,
        policy: { maxPositionAmount: 5_000_000, maxOrderAmount: 5_000_000 },
      });
      assert.deepEqual(
        snapRestored.signalBook!.candidates.map((c) => c.allocatedBudget),
        [1_000_000, 1_000_000],
      );

      // 전역 위험 한도(state.risk) 축소 후 onRiskUpdated() → 재확대 후 onRiskUpdated() 복원 검증
      store.update((s) => {
        s.risk.maxPosition = 700_000;
        s.risk.maxOrder = 500_000;
      });
      autopilot.onRiskUpdated();
      assert.deepEqual(
        autopilot.snapshot().signalBook!.candidates.map((c) => c.allocatedBudget),
        [500_000, 200_000],
      );

      store.update((s) => {
        s.risk.maxPosition = 10_000_000;
        s.risk.maxOrder = 10_000_000;
      });
      autopilot.onRiskUpdated();
      assert.deepEqual(
        autopilot.snapshot().signalBook!.candidates.map((c) => c.allocatedBudget),
        [1_000_000, 1_000_000],
      );
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);
