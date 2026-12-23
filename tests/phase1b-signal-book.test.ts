import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  FLAT_NEUTRALIZE_STATEFUL_SELL_RULES,
  alignPortfolioLegsByDate,
  allocateSignalBookBudgets,
  buildAutopilotSignalBook,
  evaluateDecorrelatedFamilies,
  evaluateSafeRule,
  evaluateStudioBridgeForSymbol,
  hasTrustedEtfBasket,
  isConfirmedConnectionBalance,
  loadConfirmedPriorBars,
  mergeHoldingsForReclamp,
  normalizeCanonicalBarDate,
  reclampSignalBook,
  resolvePositionValuationPrice,
  resolveSignalBookRuleVote,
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
import {
  STRATEGY_CATALOG,
  evaluateClose,
  warmup,
  type Holding,
  type StrategyRule,
} from '../shared/strategy-rules.ts';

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

function withTempStore(fn: (store: Store, dir: string, t: TestContext) => Promise<void> | void) {
  return async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'phase1b-signal-book-'));
    const store = new Store(join(dir, 'workspace.sqlite'));
    try {
      await fn(store, dir, t);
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
  const startedKstDate = new Date(Date.parse(startedAt) + 9 * 60 * 60 * 1_000)
    .toISOString()
    .slice(0, 10)
    .replaceAll('-', '');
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
    captureDate: startedKstDate,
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
        stage: 'paper_probation',
        eligible: true,
        armingEligible: true,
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
  withTempStore(async (store, _dir, t) => {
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
    // (store.saveMorningScanSymbol의 checked_at 기록 시각을 2026-12-07 08:30 KST로 고정해 실행 시계와 무관하게 cutoff 08:40 KST 이하 유지)
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-07T08:30:00+09:00') });
    t.after(() => t.mock.timers.reset());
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

    // 5) Fail-Closed 규칙 (c) · #401-2:
    // - unvaluedHeldEtf=true 또는 평가액 미확정(unvalued) 보유 ETF → 전면 차단(0원)
    // - 양수 평가액이 확정된 스냅샷 누락 보유 ETF(122630: 500,000원) → 전 종목·섹터 최악 상한(500,000원) 차감
    // - 대액 미확인 보유 ETF(122630: 2,000,000원 >= 한도) → 최악 상한 포화로 전면 차단(0원)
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
    assert.equal(missingHeldEtfBook.candidates.find((c) => c.code === '069500')!.exposureRoom, 142_857);
    assert.equal(missingHeldEtfBook.candidates.find((c) => c.code === '069500')!.allocatedBudget, 0);
    assert.equal(missingHeldEtfBook.candidates.find((c) => c.code === '000660')!.exposureRoom, 100_000);
    assert.equal(missingHeldEtfBook.candidates.find((c) => c.code === '000660')!.allocatedBudget, 100_000);
    assert.equal(missingHeldEtfBook.candidates.find((c) => c.code === '005930')!.exposureRoom, 0);
    assert.equal(missingHeldEtfBook.candidates.find((c) => c.code === '005930')!.allocatedBudget, 0);
    assert.equal(missingHeldEtfBook.candidates.find((c) => c.code === '035420')!.exposureRoom, 900_000);
    assert.equal(missingHeldEtfBook.candidates.find((c) => c.code === '035420')!.allocatedBudget, 900_000);

    const saturatedMissingHeldEtfBook = reclampSignalBook(book, {
      policy: basePolicy,
      risk,
      holdings: [...holdings, { code: '122630', value: 2_000_000, kind: 'etf' }],
      totalEquity: 17_000_000,
      availableCash: 15_000_000,
      resolveSector,
    });
    for (const c of saturatedMissingHeldEtfBook.candidates) {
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

// ============================================================================
// R2 방어 심화 회귀 테스트 (M1~M5 · m1~m4 전수 재현 및 검증)
// ============================================================================

function makeCandidateStub(
  overrides: Partial<PaperAutopilotCandidate> & { code: string; name: string },
): PaperAutopilotCandidate {
  return {
    kind: 'stock',
    sector: '반도체',
    heldQty: 0,
    asOfDate: '20261202',
    lastClose: 1,
    entryTriggerPrice: 1,
    breakoutOnly: false,
    stopPrice: 0,
    takeProfitPrice: 2,
    chandelierStop: null,
    atrValue: 1,
    relativeVolume: 1.5,
    votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
    studioEvidence: null,
    vetoed: false,
    vetoReasons: [],
    allocatedBudget: 80,
    originalAllocatedBudget: 80,
    exposureRoom: 100,
    subscribed: true,
    sources: ['watchlist'],
    reasons: [],
    ...overrides,
  };
}

test(
  'R2-M1. 로컬 1주×10 vs 계좌 10주×10 병합 시 더 큰 계좌 노출(100)을 채택해 동일 업종 신규 예산 0, 현재가 부재 시 build·reclamp 모두 직전 종가 우선',
  withTempStore(async (store) => {
    // (1) 단위 검증: mergeHoldingsForReclamp + resolvePositionValuationPrice
    assert.equal(resolvePositionValuationPrice({ currentPrice: null, prevClose: 70_000, avgPrice: 50_000 }), 70_000);
    assert.equal(resolvePositionValuationPrice({ currentPrice: 0, prevClose: 70_000, avgPrice: 50_000 }), 70_000);
    assert.equal(resolvePositionValuationPrice({ currentPrice: 75_000, prevClose: 70_000, avgPrice: 50_000 }), 75_000);
    assert.equal(resolvePositionValuationPrice({ currentPrice: null, prevClose: null, avgPrice: 50_000 }), 50_000);

    const merged = mergeHoldingsForReclamp({
      localPositions: [
        { code: '005930', qty: 1, kind: 'stock', currentPrice: 10, averagePrice: 10 },
      ],
      accountPositions: [
        { code: '005930', qty: 10, price: 10, average: 10 },
      ],
      accountBalanceConfirmed: true,
      resolveKind: () => 'stock',
      resolvePrevClose: () => 10,
    });
    assert.equal(merged.length, 1);
    assert.equal(merged[0].value, 100);
    assert.equal(merged[0].slotExempt, true);

    // (2) 서비스 통합 검증: 로컬 1주×10, 계좌 10주×10, 업종 한도 100 → 같은 업종 신규 후보 000660 예산 0
    const nowMs = Date.parse('2026-12-03T08:40:00+09:00');
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));
    store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('000660', '20261202', 60));

    let accountPriceStr = '10';
    let accountQtyStr = '10';
    let accountAvgStr = '10';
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
            access_token: 'tok-m1',
            expires_in: 86400,
            access_token_token_expired: '2026-12-04 00:00:00',
          });
        }
        if (url.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [
              {
                pdno: '005930',
                prdt_name: '삼성전자',
                hldg_qty: accountQtyStr,
                ord_psbl_qty: accountQtyStr,
                pchs_avg_pric: accountAvgStr,
                prpr: accountPriceStr,
              },
            ],
            output2: [{ dnca_tot_amt: '5000000', tot_evlu_amt: '6000000', prvs_rcdl_excc_amt: '5000000' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    await kis.balance(true);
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
      store.replaceAutopilotPositions(account, [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 1,
          sellableQty: 1,
          averagePrice: 10,
          currentPrice: 10,
          highestPrice: 10,
          atrValue: null,
          stopLossPrice: 9,
          chandelierStopPrice: null,
          effectiveStopPrice: 9,
          takeProfitPrice: 11,
          distanceToStopPct: 10,
          entryDay: '2026-12-03',
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 1,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      const seedBook: PaperAutopilotSignalBook = {
        day: '2026-12-03',
        inputsHash: '1'.repeat(64),
        generatedAt: new Date(nowMs).toISOString(),
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: ['000660'],
        candidates: [
          makeCandidateStub({
            code: '000660',
            name: 'SK하이닉스',
            sector: '반도체',
            allocatedBudget: 80,
            originalAllocatedBudget: 80,
            exposureRoom: 100,
          }),
        ],
        warnings: [],
        etfBaskets: {},
        unvaluedHeldEtf: false,
        constituentSectors: { '005930': '반도체', '000660': '반도체' },
      };
      store.saveAutopilotSignalBook(account, '2026-12-03', seedBook.inputsHash, seedBook, new Date(nowMs).toISOString());
      store.update((s) => {
        s.risk.maxPosition = 100;
        s.risk.maxOrder = 80;
      });
      autopilot.onRiskUpdated();
      const afterM1 = autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '000660')!;
      assert.equal(afterM1.exposureRoom, 0);
      assert.equal(afterM1.allocatedBudget, 0);

      // (3) 현재가 부재(prpr=0/null) 시 build와 reclamp가 모두 직전 종가(prevClose=69,100)를 우선 사용함을 검증
      // 005930의 저장 확정 일봉 직전 종가 확인 (60봉 uptrend_breakout: 69,100원)
      const prevClose005930 = loadConfirmedPriorBars(store, '20261203').get('005930')!.at(-1)!.close;
      accountQtyStr = '10';
      accountAvgStr = '30000'; // 평균단가 30,000원 vs 직전종가 69,100원
      accountPriceStr = '0'; // 현재가 부재 -> KIS balance에서 price: null
      const connNoPrice = await kis.balance(true);
      assert.equal(connNoPrice.balance!.positions[0].price, null);

      store.update((s) => {
        s.risk.maxPosition = prevClose005930 * 10 + 100_000;
        s.risk.maxOrder = 500_000;
      });
      const builtNoPrice = await buildAutopilotSignalBook({
        store,
        kis,
        account,
        day: '2026-12-03',
        nowMs,
        openTime: '09:00',
        policy: {
          ...DEFAULT_PAPER_AUTOPILOT_POLICY,
          maxPositionAmount: prevClose005930 * 10 + 100_000,
          maxOrderAmount: 500_000,
        },
        connection: connNoPrice,
      });
      const builtHynix = builtNoPrice.candidates.find((c) => c.code === '000660')!;
      // 직전 종가 기준 노출 = prevClose005930 * 10 → 잔여 업종 한도 = 100,000원 (평균단가 30,000원이면 491,000원이 되었을 것)
      assert.equal(builtHynix.exposureRoom, 100_000);
      assert.equal(builtHynix.allocatedBudget, 100_000);

      store.replaceAutopilotPositions(account, [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 10,
          sellableQty: 10,
          averagePrice: 30_000,
          currentPrice: null,
          highestPrice: 30_000,
          atrValue: null,
          stopLossPrice: 28_000,
          chandelierStopPrice: null,
          effectiveStopPrice: 28_000,
          takeProfitPrice: 35_000,
          distanceToStopPct: null,
          entryDay: '2026-12-03',
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 10,
          updatedAt: new Date(nowMs).toISOString(),
        },
      ]);
      store.saveAutopilotSignalBook(
        account,
        '2026-12-03',
        builtNoPrice.inputsHash,
        builtNoPrice,
        new Date(nowMs).toISOString(),
      );
      autopilot.onRiskUpdated();
      const reclampedHynix = autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '000660')!;
      assert.equal(reclampedHynix.exposureRoom, builtHynix.exposureRoom);
      assert.equal(reclampedHynix.allocatedBudget, builtHynix.allocatedBudget);
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

test('R2-M2. 구 스냅샷 이후 편입된 미평가 보유 ETF 및 빈 바스켓·음수·NaN weight ETF는 모두 예산·exposureRoom 0으로 Fail-Closed 차단', () => {
  // (1) 구 스냅샷(etfBaskets·unvaluedHeldEtf·originalAllocatedBudget 부재)에 이후 편입된 ETF 100
  const legacyBook: PaperAutopilotSignalBook = {
    day: '2026-12-03',
    inputsHash: '2'.repeat(64),
    generatedAt: '2026-12-03T00:00:00.000Z',
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: ['005930'],
    candidates: [
      {
        ...makeCandidateStub({
          code: '005930',
          name: '삼성전자',
          allocatedBudget: 80,
          exposureRoom: 100,
        }),
        originalAllocatedBudget: undefined,
      },
    ],
    warnings: [],
  };

  const blockedLegacy = reclampSignalBook(legacyBook, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
    risk: { maxPosition: 100, maxOrder: 80 },
    holdings: [{ code: '069500', value: 100, kind: 'etf' }],
    totalEquity: 10_000,
    availableCash: 10_000,
  });
  assert.equal(blockedLegacy.candidates[0].exposureRoom, 0);
  assert.equal(blockedLegacy.candidates[0].allocatedBudget, 0);

  // (2) 신규 스냅샷에서도 빈 바스켓 / 음수 weight / NaN weight / 합계 불일치(0.5) ETF 모두 차단
  const malformedBaskets: Array<[string, Record<string, Record<string, number>>]> = [
    ['빈 바스켓', { '069500': {} }],
    ['음수 weight', { '069500': { '005930': -0.2, '000660': 1.2 } }],
    ['NaN weight', { '069500': { '005930': Number.NaN } }],
    ['합계 불일치(0.5)', { '069500': { '005930': 0.5 } }],
  ];
  for (const [label, etfBaskets] of malformedBaskets) {
    assert.equal(hasTrustedEtfBasket(etfBaskets, '069500'), false, label);
    const newBook: PaperAutopilotSignalBook = {
      ...legacyBook,
      candidates: [makeCandidateStub({ code: '005930', name: '삼성전자', allocatedBudget: 80, originalAllocatedBudget: 80, exposureRoom: 100 })],
      etfBaskets,
      unvaluedHeldEtf: false,
    };
    const blocked = reclampSignalBook(newBook, {
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
      risk: { maxPosition: 100, maxOrder: 80 },
      holdings: [{ code: '069500', value: 100, kind: 'etf' }],
      totalEquity: 10_000,
      availableCash: 10_000,
    });
    assert.equal(blocked.candidates[0].exposureRoom, 0, `${label}: exposureRoom`);
    assert.equal(blocked.candidates[0].allocatedBudget, 0, `${label}: allocatedBudget`);
  }
});

test(
  'R2-M3. ETF 조회 지연 중 위험 한도 변경·arm 저장 경합 방어·onRiskUpdated 저장 실패 시 Fail-Closed 진입 보류 및 복구 해제',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T10:15:00+09:00');
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
    ]);
    store.saveMorningScanSymbol('069500', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('069500', '20261202', 60));
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));

    // (1) ETF 조회 지연 중 risk 100,000 -> 1,000 축소 시 build 반환값이 1,000 한도로 클램프됨
    store.update((s) => {
      s.risk.maxOrder = 100_000;
      s.risk.maxPosition = 100_000;
    });
    let resolveEtfWeights!: (w: Map<string, number>) => void;
    const delayedKis = {
      etfWeights: () =>
        new Promise<Map<string, number>>((resolve) => {
          resolveEtfWeights = resolve;
        }),
    } as unknown as KisClient;

    const buildPromise = buildAutopilotSignalBook({
      store,
      kis: delayedKis,
      account: 'acc-m3',
      day: '2026-12-03',
      nowMs,
      openTime: '09:00',
      policy: {
        ...DEFAULT_PAPER_AUTOPILOT_POLICY,
        maxOrderAmount: 100_000,
        maxPositionAmount: 100_000,
      },
      connection: makeConnection({ cash: 10_000_000, totalEquity: 10_000_000 }),
    });

    // ETF 조회가 대기 중일 때 전역 위험 한도를 100,000 -> 1,000으로 축소
    store.update((s) => {
      s.risk.maxOrder = 1_000;
      s.risk.maxPosition = 1_000;
    });
    resolveEtfWeights(new Map([['005930', 1]]));
    const builtAfterDrop = await buildPromise;
    const builtSamsung = builtAfterDrop.candidates.find((c) => c.code === '005930')!;
    assert.ok(builtSamsung.allocatedBudget <= 1_000, `expected <= 1000, got ${builtSamsung.allocatedBudget}`);
    assert.ok(builtSamsung.exposureRoom <= 1_000, `expected <= 1000, got ${builtSamsung.exposureRoom}`);

    // (2) arm() 저장 직전 경합에서 onRiskUpdated()가 먼저 완료되어도 구 한도(100,000)로 덮어쓰지 않음 + (3) 저장 실패 보류·복구
    store.update((s) => {
      s.risk.maxOrder = 100_000;
      s.risk.maxPosition = 100_000;
    });
    let resolveEtfInArm!: () => void;
    let etfInArmEntered!: () => void;
    const etfEnteredPromise = new Promise<void>((r) => {
      etfInArmEntered = r;
    });
    let buyOrderRequests = 0;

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
            access_token: 'tok-m3',
            expires_in: 86400,
            access_token_token_expired: '2026-12-04 00:00:00',
          });
        }
        if (url.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000', prvs_rcdl_excc_amt: '10000000' }],
          });
        }
        if (url.pathname.endsWith('/inquire-daily-ccld')) {
          return Response.json({ rt_cd: '0', output1: [] });
        }
        if (url.pathname.endsWith('/inquire-component-stock-price')) {
          etfInArmEntered();
          await new Promise<void>((r) => {
            resolveEtfInArm = r;
          });
          return Response.json({
            rt_cd: '0',
            output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100.0' }],
          });
        }
        if (url.pathname.endsWith('/order-cash')) {
          buyOrderRequests++;
          return Response.json({ rt_cd: '0', output: { ODNO: '000001', KRX_FWDG_ORD_ORGNO: '91252' } });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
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
      // 장전 확정 기준자산 시드로 baselineUnverified 우회
      store.saveAutopilotBaselineState(account, '2026-12-03', {
        preOpenVerified: true,
        unverified: false,
        reason: null,
        updatedAt: '2026-12-02T23:50:00.000Z',
      });
      store.seedOrRaiseAutopilotBaseline({
        account,
        day: '2026-12-03',
        currentEquity: 10_000_000,
        candidateBaselineEquity: 10_000_000,
        dailyLossLimit: 300_000,
        nowIso: '2026-12-02T23:50:00.000Z',
      });

      const armPromise = autopilot.arm({});
      await etfEnteredPromise;
      // arm() 진행 중 위험 한도 100,000 -> 1,000 축소 + onRiskUpdated 선행 실행
      store.update((s) => {
        s.risk.maxOrder = 1_000;
        s.risk.maxPosition = 1_000;
      });
      autopilot.onRiskUpdated();
      resolveEtfInArm();

      const armedSnap = await armPromise;
      const armedSamsung = armedSnap.signalBook!.candidates.find((c) => c.code === '005930')!;
      assert.ok(armedSamsung.allocatedBudget <= 1_000);
      assert.ok(armedSamsung.exposureRoom <= 1_000);
      assert.equal(autopilot.isRiskReclampPending(), false);

      // (3) onRiskUpdated() 저장 오류 주입 → 3회 재시도 후 예외 전파 + Fail-Closed 보류(isRiskReclampPending=true)
      // 먼저 한도를 100,000으로 올린 뒤 다시 1,000으로 줄일 때 저장 실패를 주입해 구 예산(100,000)이 DB에 남도록 재현
      store.update((s) => {
        s.risk.maxOrder = 100_000;
        s.risk.maxPosition = 100_000;
      });
      // originalAllocatedBudget=100,000인 신규 북을 저장해 구 예산 상태 생성
      const bigBook: PaperAutopilotSignalBook = {
        ...armedSnap.signalBook!,
        candidates: armedSnap.signalBook!.candidates.map((c) =>
          c.code === '005930'
            ? { ...c, allocatedBudget: 100_000, originalAllocatedBudget: 100_000, exposureRoom: 100_000 }
            : c,
        ),
      };
      store.saveAutopilotSignalBook(account, '2026-12-03', bigBook.inputsHash, bigBook, new Date(nowMs).toISOString());

      store.update((s) => {
        s.risk.maxOrder = 1_000;
        s.risk.maxPosition = 1_000;
      });
      const origSave = store.saveAutopilotSignalBook.bind(store);
      let saveAttempts = 0;
      let failSave = true;
      store.saveAutopilotSignalBook = (...args: Parameters<typeof origSave>) => {
        saveAttempts++;
        if (failSave) throw new Error('SQLITE_BUSY: injected save failure');
        return origSave(...args);
      };

      assert.throws(() => autopilot.onRiskUpdated(), /injected save failure/);
      assert.equal(saveAttempts, 3, '제한된 즉시 재시도 3회 수행 후 실패 전파');
      assert.equal(autopilot.isRiskReclampPending(), true, '저장 실패 시 신규 진입 보류 상태 활성화');

      // 보류 중에는 구 예산(100,000)이 DB에 남아있더라도 신규 진입 실행 시 차단되어 주문 0건!
      const blockedCheck = (autopilot as unknown as {
        ensureRiskReclampCurrentOrBlock(acc: string, d: string): boolean;
      }).ensureRiskReclampCurrentOrBlock(account, '2026-12-03');
      assert.equal(blockedCheck, false);
      assert.equal(buyOrderRequests, 0);

      // 저장 정상화 후 복구 성공 시 보류 상태 해제 및 최신 1,000 한도로 SignalBook 반영
      failSave = false;
      const recoveredCheck = (autopilot as unknown as {
        ensureRiskReclampCurrentOrBlock(acc: string, d: string): boolean;
      }).ensureRiskReclampCurrentOrBlock(account, '2026-12-03');
      assert.equal(recoveredCheck, true);
      assert.equal(autopilot.isRiskReclampPending(), false);
      const recoveredSamsung = autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '005930')!;
      assert.equal(recoveredSamsung.allocatedBudget, 0, '1,000원 한도는 1주 최소 필요 예산 미만으로 0원 절사');
      assert.equal(recoveredSamsung.exposureRoom, 1_000);

      // 1주 매수 가능한 한도(75,000원)로 재갱신 시 정확히 75,000원으로 재클램프 반영 확인
      store.update((s) => {
        s.risk.maxOrder = 75_000;
        s.risk.maxPosition = 75_000;
      });
      autopilot.onRiskUpdated();
      const viableSamsung = autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '005930')!;
      assert.equal(viableSamsung.allocatedBudget, 75_000);
      assert.equal(viableSamsung.exposureRoom, 75_000);
      store.saveAutopilotSignalBook = origSave;
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

test('R2-M4. 매도 완료 후보(스냅샷 heldQty=1, 현재 보유 0)와 로컬·계좌 불일치/잔고 미확정 시 신규 포지션 슬롯 우회 차단', () => {
  const book: PaperAutopilotSignalBook = {
    day: '2026-12-03',
    inputsHash: '4'.repeat(64),
    generatedAt: '2026-12-03T00:00:00.000Z',
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: ['005930'],
    candidates: [
      makeCandidateStub({
        code: '005930',
        name: '삼성전자',
        sector: '반도체',
        heldQty: 1, // 최초 스냅샷에는 보유 1주였으나 이후 매도 완료
        allocatedBudget: 80,
        originalAllocatedBudget: 80,
        exposureRoom: 100,
      }),
    ],
    warnings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
  };

  // (1) maxPositions=1, 다른 종목(000660) 1개 보유 중, 005930은 현재 보유 0 → 예산 0!
  const reclamped = reclampSignalBook(book, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositions: 1, maxPositionAmount: 100, maxOrderAmount: 80 },
    risk: { maxPosition: 100, maxOrder: 80 },
    holdings: [{ code: '000660', value: 10, kind: 'stock' }],
    totalEquity: 10_000,
    availableCash: 10_000,
    resolveSector: (c) => (c === '000660' ? '인터넷' : '반도체'),
  });
  assert.equal(reclamped.candidates[0].allocatedBudget, 0);

  // (2) 로컬 1주 / 계좌 0주 불일치(매도 완료) 시 mergeHoldingsForReclamp가 slotExempt=false를 부여해 슬롯 면제 차단!
  const mismatchHoldings = mergeHoldingsForReclamp({
    localPositions: [{ code: '005930', qty: 1, kind: 'stock', currentPrice: 10, averagePrice: 10 }],
    accountPositions: [{ code: '000660', qty: 1, price: 10, average: 10 }],
    accountBalanceConfirmed: true,
    resolveKind: () => 'stock',
    resolvePrevClose: () => 10,
  });
  const samsungHolding = mismatchHoldings.find((h) => h.code === '005930')!;
  assert.equal(samsungHolding.slotExempt, false);
  const reclampedMismatch = reclampSignalBook(book, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositions: 1, maxPositionAmount: 100, maxOrderAmount: 80 },
    risk: { maxPosition: 100, maxOrder: 80 },
    holdings: mismatchHoldings,
    totalEquity: 10_000,
    availableCash: 10_000,
    resolveSector: (c) => (c === '000660' ? '인터넷' : '반도체'),
  });
  assert.equal(reclampedMismatch.candidates[0].allocatedBudget, 0);

  // (3) 잔고 미확정(totalEquity=null, availableCash=null) 시에도 슬롯 면제 불가 → 예산 0
  const reclampedUnconfirmed = reclampSignalBook(book, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositions: 1, maxPositionAmount: 100, maxOrderAmount: 80 },
    risk: { maxPosition: 100, maxOrder: 80 },
    holdings: [{ code: '005930', value: 10, kind: 'stock', slotExempt: true }],
    totalEquity: null,
    availableCash: null,
  });
  assert.equal(reclampedUnconfirmed.candidates[0].allocatedBudget, 0);
});

test(
  'R2-M5. 무코드 위험 제목 발행사 매칭: 일반명사 문장 오탐 0건 & 구분자(-, :, 괄호, 법인격, 코드) 미탐 0건 및 SignalBook veto 연결',
  withTempStore(async (store) => {
    const daesang = { code: '001680', name: '대상' };
    const samsung = { code: '005930', name: '삼성전자' };
    const hyundai = { code: '005380', name: '현대차' };

    // 오탐 차단(비매칭) 필수 케이스
    const nonMatchingCases: Array<[string, { code: string; name: string }]> = [
      ['상장폐지 대상 기업 발표', daesang],
      ['관리종목 지정 대상 종목 안내', daesang],
      ['매매거래정지 대상 지정 예고', daesang],
      ['대상홀딩스-거래정지 안내', daesang],
      ['대상-홀딩스 거래정지 안내', daesang],
      ['(주)대상홀딩스 거래정지 안내', daesang],
      ['삼성전자우-거래정지', samsung],
      ['현대차증권-거래정지', hyundai],
      ['현대차-증권 거래정지', hyundai],
    ];
    for (const [title, cand] of nonMatchingCases) {
      assert.equal(matchesDisclosureItem({ title }, cand), false, `오탐 차단 실패: "${title}" vs ${cand.name}`);
    }

    // 미탐 차단(매칭) 필수 케이스
    const matchingCases: Array<[string, { code: string; name: string }]> = [
      ['대상-거래정지 안내', daesang],
      ['대상 - 상장폐지 실질심사', daesang],
      ['대상: 상장폐지 실질심사', daesang],
      ['[대상] 거래정지 안내', daesang],
      ['(주)대상 거래정지', daesang],
      ['㈜대상 거래정지', daesang],
      ['대상(001680) 거래정지', daesang],
      ['삼성전자우-거래정지', { code: '005935', name: '삼성전자우' }],
      ['현대차증권-거래정지', { code: '001500', name: '현대차증권' }],
      ['현대차-거래정지 안내', hyundai],
    ];
    for (const [title, cand] of matchingCases) {
      assert.equal(matchesDisclosureItem({ title }, cand), true, `미탐 차단 실패: "${title}" vs ${cand.name}`);
    }

    // SignalBook veto 통합 검증: '상장폐지 대상 기업 발표'는 veto=false, '대상-거래정지 안내'는 veto=true
    seedMasters(store, [{ code: '001680', name: '대상', sector: '식품' }]);
    store.saveMorningScanSymbol('001680', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('001680', '20261202', 60));

    const bookNoFalsePositive = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-m5',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
      extraDisclosures: [
        {
          publisher: 'RSS',
          title: '상장폐지 대상 기업 발표',
          url: 'https://example.com/m5/fp',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
      ],
    });
    assert.equal(bookNoFalsePositive.candidates.find((c) => c.code === '001680')?.vetoed, false);

    const bookHyphenVeto = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-m5',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
      extraDisclosures: [
        {
          publisher: 'RSS',
          title: '대상-거래정지 안내',
          url: 'https://example.com/m5/tp',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
      ],
    });
    assert.equal(bookHyphenVeto.candidates.find((c) => c.code === '001680')?.vetoed, true);
  }),
);

test('R2-m1. 혼합 날짜(ISO·compact) 정규화로 미래 봉 lookahead 배제·정상 교집합·동일 날짜 OHLCV 충돌 거부', () => {
  assert.equal(normalizeCanonicalBarDate('2026-12-04'), '20261204');
  assert.equal(normalizeCanonicalBarDate('20261202'), '20261202');
  assert.equal(normalizeCanonicalBarDate('2026-02-30'), null);

  // (1) loadConfirmedPriorBars 격리 저장소 대역: 2026-12-04(ISO 미래 봉) + 20261202 + 2026-12-02(동일 OHLCV 중복)
  const barDec02: StoredBar = {
    code: '005930',
    date: '20261202',
    open: 70_000,
    high: 71_000,
    low: 69_000,
    close: 70_500,
    volume: 1_000_000,
    adjustment: 'raw',
    source: 'kis-rest',
    collectedAt: '2026-12-02T07:00:00.000Z',
  };
  const fakeStoreMixed = {
    morningRecentBars: () =>
      new Map<string, StoredBar[]>([
        [
          '005930',
          [
            { ...barDec02, date: '2026-12-04' }, // 미래 봉(ISO) → 20261203 기준 배제!
            barDec02,
            { ...barDec02, date: '2026-12-02' }, // 동일 OHLCV ISO 중복 → 1건으로 정규화 중복 제거
          ],
        ],
        [
          '000660',
          [
            { ...barDec02, code: '000660', date: '20261202', close: 150_000, high: 151_000, low: 149_000, open: 150_000 },
            { ...barDec02, code: '000660', date: '2026-12-02', close: 155_000, high: 156_000, low: 149_000, open: 150_000 }, // 충돌!
          ],
        ],
      ]),
    dailyRuns: () => [],
    dailyBars: () => [],
  } as unknown as Store;

  const loaded = loadConfirmedPriorBars(fakeStoreMixed, '20261203');
  assert.equal(loaded.get('005930')?.length, 1);
  assert.equal(loaded.get('005930')?.[0].date, '20261202');
  // 동일 날짜 상이 OHLCV 충돌 시계열(000660)은 거부됨
  assert.equal(loaded.has('000660'), false);

  // (2) alignPortfolioLegsByDate: 한 레그는 ISO(YYYY-MM-DD), 다른 레그는 compact(YYYYMMDD)여도 정상 교집합 생성
  const compactBarsA = makeKrxTradingBars('005930', '20261202', 25);
  const isoBarsB = makeKrxTradingBars('000660', '20261202', 25).map((b) => ({
    ...b,
    date: `${b.date.slice(0, 4)}-${b.date.slice(4, 6)}-${b.date.slice(6, 8)}`,
  }));
  const aligned = alignPortfolioLegsByDate(
    [
      { code: '005930', bars: compactBarsA },
      { code: '000660', bars: isoBarsB },
    ],
    20,
  );
  assert.equal(aligned.ok, true);
  if (aligned.ok) {
    assert.equal(aligned.commonDates.length, 25);
    assert.equal(aligned.alignedLegs[1].bars.at(-1)?.date, '20261202');
  }

  // (3) alignPortfolioLegsByDate: 레그 내 동일 날짜 상이 OHLCV 충돌 거부
  const conflicted = alignPortfolioLegsByDate(
    [
      { code: '005930', bars: compactBarsA },
      {
        code: '000660',
        bars: [...isoBarsB, { ...isoBarsB[0], close: isoBarsB[0].close + 500, high: isoBarsB[0].high + 500 }],
      },
    ],
    20,
  );
  assert.equal(conflicted.ok, false);
  if (!conflicted.ok) {
    assert.ok(conflicted.reason.includes('OHLCV 충돌'));
  }
});

test('R2-m2. 원본 예산만 누락된 부분 스냅샷 후보는 한도 완화 시 allocatedBudget뿐 아니라 exposureRoom도 하향 전용으로 유지', () => {
  const partialBook: PaperAutopilotSignalBook = {
    day: '2026-12-03',
    inputsHash: '5'.repeat(64),
    generatedAt: '2026-12-03T00:00:00.000Z',
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: ['005930'],
    candidates: [
      {
        ...makeCandidateStub({
          code: '005930',
          name: '삼성전자',
          allocatedBudget: 5,
          exposureRoom: 5,
        }),
        originalAllocatedBudget: undefined,
      },
    ],
    warnings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
  };

  const relaxed = reclampSignalBook(partialBook, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 100 },
    risk: { maxPosition: 100, maxOrder: 100 },
    holdings: [],
    totalEquity: 10_000,
    availableCash: 10_000,
  });
  assert.equal(relaxed.candidates[0].allocatedBudget, 5);
  assert.equal(relaxed.candidates[0].exposureRoom, 5);
});

test('R2-m3. totalEquity <= 0·음수·비유한 잔고와 양수 현금 공존 시 신규 배분 예산 0으로 Fail-Closed 차단', () => {
  const candidates = [
    makeCandidateStub({
      code: '005930',
      name: '삼성전자',
      allocatedBudget: 80,
      originalAllocatedBudget: 80,
      exposureRoom: 100,
    }),
  ];
  const badBalances: Array<[string, number, number]> = [
    ['totalEquity=0, cash=1000', 0, 1_000],
    ['totalEquity=-100, cash=1000', -100, 1_000],
    ['totalEquity=NaN, cash=1000', Number.NaN, 1_000],
    ['totalEquity=1000, cash=Infinity', 1_000, Number.POSITIVE_INFINITY],
    ['totalEquity=1000, cash=-50', 1_000, -50],
  ];
  for (const [label, totalEquity, availableCash] of badBalances) {
    const res = allocateSignalBookBudgets({
      candidates,
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
      risk: { maxPosition: 100, maxOrder: 80 },
      cautiousMacro: false,
      holdings: [],
      etfBaskets: {},
      unvaluedHeldEtf: false,
      resolveSector: () => '반도체',
      totalEquity,
      availableCash,
      capByOriginalBudget: true,
      downwardOnly: false,
    });
    assert.equal(res[0].allocatedBudget, 0, label);
  }
});

test('R2-m4. 동일 업종 경쟁 시 주문 한도 50→80 완화 우선순위 재배분([50,50]→[80,20]): 합계 100·원본 상한 80·최우선 단조성 검증', () => {
  const book: PaperAutopilotSignalBook = {
    day: '2026-12-03',
    inputsHash: '6'.repeat(64),
    generatedAt: '2026-12-03T00:00:00.000Z',
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: ['005930', '000660'],
    candidates: [
      makeCandidateStub({
        code: '005930',
        name: '삼성전자',
        sector: '반도체',
        allocatedBudget: 80,
        originalAllocatedBudget: 80,
        exposureRoom: 100,
      }),
      makeCandidateStub({
        code: '000660',
        name: 'SK하이닉스',
        sector: '반도체',
        allocatedBudget: 20,
        originalAllocatedBudget: 80,
        exposureRoom: 20,
      }),
    ],
    warnings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
  };

  const at50 = reclampSignalBook(book, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 50 },
    risk: { maxPosition: 100, maxOrder: 50 },
    holdings: [],
    totalEquity: 10_000,
    availableCash: 10_000,
  });
  const at80 = reclampSignalBook(at50, {
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
    risk: { maxPosition: 100, maxOrder: 80 },
    holdings: [],
    totalEquity: 10_000,
    availableCash: 10_000,
  });

  const budgets50 = at50.candidates.map((c) => c.allocatedBudget);
  const budgets80 = at80.candidates.map((c) => c.allocatedBudget);
  assert.deepEqual(budgets50, [50, 50]);
  assert.deepEqual(budgets80, [80, 20]);
  assert.equal(budgets50[0] + budgets50[1], 100);
  assert.equal(budgets80[0] + budgets80[1], 100);
  assert.ok(budgets80[0] >= budgets50[0], '최우선 후보는 한도 완화 시 단조 비감소');
  for (const c of at80.candidates) {
    assert.ok(c.allocatedBudget <= c.originalAllocatedBudget!, '각 후보 원본 상한 80 준수');
  }
});

// ============================================================================
// R3 마감 핀셋 패치 회귀 테스트 (R3-1 ~ R3-6 전수 재현 및 검증)
// ============================================================================

test(
  'R3-1. 가격 미확인 보유(10주, 현재가·직전종가·평균단가 모두 0/null/NaN) → build·reclamp 모두 영향 범위 0원 차단, 봉 부재 대체가(10,000) 미오용 및 가격 확보 시 정상 복구',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T08:40:00+09:00');
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '099999', name: '미분류종목' }, // 업종 미상
    ]);
    // 000660, 035420만 확정 일봉 시드 (보유 종목 005930은 확정 일봉 의도적 부재 → prevClose 없음!)
    store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('000660', '20261202', 60));
    store.saveMorningScanSymbol('035420', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('035420', '20261202', 60));

    // (1) buildAutopilotSignalBook: 005930 보유 10주, price=null, prevClose 없음, average=0 → 같은 업종 000660 예산·exposureRoom 0!
    store.update((s) => {
      s.risk.maxPosition = 100;
      s.risk.maxOrder = 100;
    });
    const unvaluedBuild = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-r3-1',
      day: '2026-12-03',
      nowMs,
      openTime: '09:00',
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 100 },
      connection: makeConnection({
        cash: 10_000,
        totalEquity: 10_000,
        positions: [{ code: '005930', name: '삼성전자', qty: 10, average: 0, price: null }],
      }),
    });
    const hynixUnvalued = unvaluedBuild.candidates.find((c) => c.code === '000660')!;
    const samsungUnvalued = unvaluedBuild.candidates.find((c) => c.code === '005930')!;
    assert.equal(samsungUnvalued.lastClose, 10_000, '봉 부재 보유 후보는 표시용 대체 가격(10,000)을 가질 수 있다');
    assert.equal(hynixUnvalued.exposureRoom, 0);
    assert.equal(hynixUnvalued.allocatedBudget, 0);
    assert.ok(unvaluedBuild.warnings.some((w) => w.includes('평가단가를 확인할 수 없어')));

    // (2) service.ts reclamp: 봉 부재 후보의 대체 lastClose(10,000)를 확정 prevClose로 오용하지 않고
    //     여전히 unvalued=true로 차단하며, 유효 가격 확보 시 정상 복구됨을 검증
    let acctPrice = '0';
    let acctAvg = '0';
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
            access_token: 'tok-r3-1',
            expires_in: 86400,
            access_token_token_expired: '2026-12-04 00:00:00',
          });
        }
        if (url.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [
              {
                pdno: '005930',
                prdt_name: '삼성전자',
                hldg_qty: '10',
                ord_psbl_qty: '10',
                pchs_avg_pric: acctAvg,
                prpr: acctPrice,
              },
            ],
            output2: [{ dnca_tot_amt: '10000', tot_evlu_amt: '10000', prvs_rcdl_excc_amt: '10000' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    await kis.balance(true);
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
      const seedBook: PaperAutopilotSignalBook = {
        day: '2026-12-03',
        inputsHash: 'a'.repeat(64),
        generatedAt: new Date(nowMs).toISOString(),
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: ['005930', '000660'],
        candidates: [
          makeCandidateStub({
            code: '005930',
            name: '삼성전자',
            sector: '반도체',
            heldQty: 10,
            lastClose: 10_000, // 봉 부재 대체 가격 — reclamp가 이를 확정 prevClose로 오용하면 안 됨!
            allocatedBudget: 0,
            originalAllocatedBudget: 0,
            exposureRoom: 0,
          }),
          makeCandidateStub({
            code: '000660',
            name: 'SK하이닉스',
            sector: '반도체',
            allocatedBudget: 80,
            originalAllocatedBudget: 80,
            exposureRoom: 100,
          }),
        ],
        warnings: [],
        etfBaskets: {},
        unvaluedHeldEtf: false,
        constituentSectors: { '005930': '반도체', '000660': '반도체' },
      };
      store.saveAutopilotSignalBook(account, '2026-12-03', seedBook.inputsHash, seedBook, new Date(nowMs).toISOString());
      autopilot.onRiskUpdated();
      const reclampedBlocked = autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '000660')!;
      assert.equal(reclampedBlocked.exposureRoom, 0);
      assert.equal(reclampedBlocked.allocatedBudget, 0);

      // 유효 가격(단가 2원 → 10주=20원, 반도체 한도 100 중 잔여 80원) 확보 시 정상 복구
      acctPrice = '2';
      acctAvg = '2';
      await kis.balance(true);
      autopilot.onRiskUpdated();
      const reclampedRecovered = autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '000660')!;
      assert.equal(reclampedRecovered.exposureRoom, 80);
      assert.equal(reclampedRecovered.allocatedBudget, 80);
    } finally {
      autopilot.close();
      realtime.stop(true);
    }

    // (3) 가격 미확인 ETF 보유 및 업종 미상 보유 시 전체 신규 후보(타 업종 포함) 0원 차단
    const multiSectorBook: PaperAutopilotSignalBook = {
      day: '2026-12-03',
      inputsHash: 'b'.repeat(64),
      generatedAt: new Date(nowMs).toISOString(),
      midSession: false,
      cautiousMacro: false,
      studioCandidatesUsed: 0,
      subscribedCodes: ['000660', '035420'],
      candidates: [
        makeCandidateStub({ code: '000660', name: 'SK하이닉스', sector: '반도체', allocatedBudget: 80, originalAllocatedBudget: 80, exposureRoom: 100 }),
        makeCandidateStub({ code: '035420', name: 'NAVER', sector: '인터넷', allocatedBudget: 80, originalAllocatedBudget: 80, exposureRoom: 100 }),
      ],
      warnings: [],
      etfBaskets: { '069500': { '005930': 1 } },
      unvaluedHeldEtf: false,
    };
    const blockedByUnvaluedEtf = reclampSignalBook(multiSectorBook, {
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
      risk: { maxPosition: 100, maxOrder: 80 },
      holdings: [{ code: '069500', value: 0, kind: 'etf', unvalued: true }],
      totalEquity: 10_000,
      availableCash: 10_000,
    });
    for (const c of blockedByUnvaluedEtf.candidates) {
      assert.equal(c.exposureRoom, 0);
      assert.equal(c.allocatedBudget, 0);
    }

    const blockedByUnknownSector = reclampSignalBook(multiSectorBook, {
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
      risk: { maxPosition: 100, maxOrder: 80 },
      holdings: [{ code: '099999', value: 0, kind: 'stock', unvalued: true }],
      totalEquity: 10_000,
      availableCash: 10_000,
    });
    for (const c of blockedByUnknownSector.candidates) {
      assert.equal(c.exposureRoom, 0);
      assert.equal(c.allocatedBudget, 0);
    }
  }),
);

test(
  'R3-2. onRiskUpdated가 최신 계좌 보유(10주×10 → 예산 0)를 저장한 뒤 옛 connection(보유 0)을 받은 commitSignalBookWithRiskGuard가 덮어쓰지 않고 0원 유지',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T08:40:00+09:00');
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));
    store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('000660', '20261202', 60));
    store.update((s) => {
      s.risk.maxPosition = 100;
      s.risk.maxOrder = 80;
    });

    let balanceHasHolding = false;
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
            access_token: 'tok-r3-2',
            expires_in: 86400,
            access_token_token_expired: '2026-12-04 00:00:00',
          });
        }
        if (url.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: balanceHasHolding
              ? [
                  {
                    pdno: '005930',
                    prdt_name: '삼성전자',
                    hldg_qty: '10',
                    ord_psbl_qty: '10',
                    pchs_avg_pric: '10',
                    prpr: '10',
                  },
                ]
              : [],
            output2: [{ dnca_tot_amt: '10000', tot_evlu_amt: '10000', prvs_rcdl_excc_amt: '10000' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );

    // 1) 옛 connection 스냅샷(보유 0) 캡처
    const oldConn = await kis.balance(true);
    assert.equal(oldConn.balance!.positions.length, 0);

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
      const staleCandidateBook: PaperAutopilotSignalBook = {
        day: '2026-12-03',
        inputsHash: 'c'.repeat(64),
        generatedAt: new Date(nowMs).toISOString(),
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: ['000660'],
        candidates: [
          makeCandidateStub({
            code: '000660',
            name: 'SK하이닉스',
            sector: '반도체',
            allocatedBudget: 80,
            originalAllocatedBudget: 80,
            exposureRoom: 100,
          }),
        ],
        warnings: [],
        etfBaskets: {},
        unvaluedHeldEtf: false,
        constituentSectors: { '005930': '반도체', '000660': '반도체' },
      };
      store.saveAutopilotSignalBook(
        account,
        '2026-12-03',
        staleCandidateBook.inputsHash,
        staleCandidateBook,
        new Date(nowMs).toISOString(),
      );

      // 2) 최신 잔고(같은 업종 10주×10=100)가 반영된 상태에서 onRiskUpdated()가 예산 0을 저장
      balanceHasHolding = true;
      await kis.balance(true);
      autopilot.onRiskUpdated();
      assert.equal(
        autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '000660')!.allocatedBudget,
        0,
      );

      // 3) 같은 riskRevision에서 옛 connection(보유 0)으로 commitSignalBookWithRiskGuard 실행 → 반환·저장 모두 0 유지!
      const currentRev = (autopilot as unknown as {
        observeCurrentRisk(): { observedRev: number };
      }).observeCurrentRisk().observedRev;
      const committed = (autopilot as unknown as {
        commitSignalBookWithRiskGuard(p: {
          account: string;
          day: string;
          candidateBook: PaperAutopilotSignalBook;
          buildPolicy: PaperAutopilotPolicy;
          buildStartRiskRev: number;
          connection: ConnectionState;
          nowIso: string;
        }): PaperAutopilotSignalBook;
      }).commitSignalBookWithRiskGuard({
        account,
        day: '2026-12-03',
        candidateBook: staleCandidateBook,
        buildPolicy: store.autopilotConfig().policy,
        buildStartRiskRev: currentRev,
        connection: oldConn,
        nowIso: new Date(nowMs + 1_000).toISOString(),
      });

      assert.equal(committed.candidates.find((c) => c.code === '000660')!.allocatedBudget, 0);
      assert.equal(
        autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '000660')!.allocatedBudget,
        0,
      );
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

test(
  'R3-3. onRiskUpdated 없이 저장소 주문한도 80→20 변경 시 관측 세대만 상승, 저장 성공 전까지 2·3회차 진입 가드 계속 false 유지 및 저장 성공 후 true 전환(보호 매도 비차단)',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T10:15:00+09:00');
    seedMasters(store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));
    store.update((s) => {
      s.risk.maxPosition = 100;
      s.risk.maxOrder = 80;
    });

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
            access_token: 'tok-r3-3',
            expires_in: 86400,
            access_token_token_expired: '2026-12-04 00:00:00',
          });
        }
        if (url.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000', tot_evlu_amt: '10000', prvs_rcdl_excc_amt: '10000' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    await kis.balance(true);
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
      const seedBook: PaperAutopilotSignalBook = {
        day: '2026-12-03',
        inputsHash: 'd'.repeat(64),
        generatedAt: new Date(nowMs).toISOString(),
        midSession: true,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: ['005930'],
        candidates: [
          makeCandidateStub({
            code: '005930',
            name: '삼성전자',
            sector: '반도체',
            allocatedBudget: 80,
            originalAllocatedBudget: 80,
            exposureRoom: 100,
          }),
        ],
        warnings: [],
        etfBaskets: {},
        unvaluedHeldEtf: false,
      };
      store.saveAutopilotSignalBook(account, '2026-12-03', seedBook.inputsHash, seedBook, new Date(nowMs).toISOString());
      assert.equal(autopilot.isRiskReclampPending(), false);

      // 1) onRiskUpdated 호출 없이 저장소 주문한도를 80 → 20으로 직접 변경
      store.update((s) => {
        s.risk.maxOrder = 20;
      });

      // 2) 전송 직전 검사(1회차)에서 관측: observedRiskRevision만 상승하고 appliedRiskRevision은 그대로!
      const obs1 = (autopilot as unknown as {
        observeCurrentRisk(): { observedRev: number; sig: string };
      }).observeCurrentRisk();
      assert.equal(obs1.observedRev, 1);
      assert.equal(autopilot.isRiskReclampPending(), true, '관측만으로는 반영 세대가 올라가지 않는다');

      // 3) 재클램프 저장 실패(미영속) 상태에서는 2회차·3회차 진입 가드 모두 계속 false 유지
      const origSave = store.saveAutopilotSignalBook.bind(store);
      let successfulSaves = 0;
      let blockSave = true;
      store.saveAutopilotSignalBook = (...args: Parameters<typeof origSave>) => {
        if (blockSave) throw new Error('SQLITE_BUSY: blocked during R3-3 check');
        successfulSaves++;
        return origSave(...args);
      };
      const guard = autopilot as unknown as {
        ensureRiskReclampCurrentOrBlock(acc: string, d: string): boolean;
      };
      assert.equal(guard.ensureRiskReclampCurrentOrBlock(account, '2026-12-03'), false, '2회차 진입 가드 차단');
      assert.equal(guard.ensureRiskReclampCurrentOrBlock(account, '2026-12-03'), false, '3회차 진입 가드 차단');
      assert.equal(successfulSaves, 0);
      assert.equal(autopilot.isRiskReclampPending(), true);
      assert.equal(
        autopilot.snapshot().signalBook!.candidates[0].allocatedBudget,
        80,
        '저장 실패 동안 DB는 아직 구 예산이나 진입 가드가 계속 차단한다',
      );

      // 4) 저장 정상화 후 진입 가드가 재클램프·영속 저장(예산 20)을 실제로 완료해야만 true로 전환!
      blockSave = false;
      assert.equal(guard.ensureRiskReclampCurrentOrBlock(account, '2026-12-03'), true);
      assert.equal(successfulSaves, 1);
      assert.equal(autopilot.isRiskReclampPending(), false);
      assert.equal(autopilot.snapshot().signalBook!.candidates[0].allocatedBudget, 20);
      store.saveAutopilotSignalBook = origSave;
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

test(
  'R3-4. 계좌 조회 실패(status=error 또는 complete=false) 후 남은 KIS 캐시 잔고는 reclamp 상향 복원(1→20) 및 build 슬롯 면제(1/1→99) 모두 차단',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T08:40:00+09:00');
    seedMasters(store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));

    const errorCachedConn: ConnectionState = {
      ...makeConnection({
        cash: 10_000,
        totalEquity: 10_000,
        positions: [{ code: '005930', name: '삼성전자', qty: 1, average: 1, price: 1 }],
      }),
      status: {
        ...makeConnection().status,
        phase: 'error',
        complete: true,
        error: 'upstream 500',
      },
    };
    const incompleteCachedConn: ConnectionState = {
      ...makeConnection({
        cash: 10_000,
        totalEquity: 10_000,
        positions: [{ code: '005930', name: '삼성전자', qty: 1, average: 1, price: 1 }],
      }),
      status: {
        ...makeConnection().status,
        phase: 'ready',
        complete: false,
      },
    };
    assert.equal(isConfirmedConnectionBalance(errorCachedConn), false);
    assert.equal(isConfirmedConnectionBalance(incompleteCachedConn), false);

    // (1) 최초 build: maxPositions=1, 보유 1/1(점수 >= 1), 캐시 잔고(error / complete=false) → 예산 0 (99 아님!)
    store.update((s) => {
      s.risk.maxPosition = 100;
      s.risk.maxOrder = 99;
    });
    for (const [label, conn] of [
      ['status=error', errorCachedConn],
      ['complete=false', incompleteCachedConn],
    ] as const) {
      const built = await buildAutopilotSignalBook({
        store,
        kis: createFakeKis(),
        account: 'acc-r3-4',
        day: '2026-12-03',
        nowMs,
        openTime: '09:00',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositions: 1, maxPositionAmount: 100, maxOrderAmount: 99 },
        connection: conn,
      });
      const cand = built.candidates.find((c) => c.code === '005930')!;
      assert.equal(cand.allocatedBudget, 0, `build(${label})에서 캐시 잔고로 예산이 배정되면 안 된다`);
    }

    // (2) reclamp: 종전 예산 1 → 정책 한도 20으로 완화해도 balanceConfirmed=false이면 상향 불가(<= 1 유지!)
    const tightenedBook: PaperAutopilotSignalBook = {
      day: '2026-12-03',
      inputsHash: 'e'.repeat(64),
      generatedAt: new Date(nowMs).toISOString(),
      midSession: false,
      cautiousMacro: false,
      studioCandidatesUsed: 0,
      subscribedCodes: ['005930'],
      candidates: [
        makeCandidateStub({
          code: '005930',
          name: '삼성전자',
          sector: '반도체',
          heldQty: 0,
          allocatedBudget: 1,
          originalAllocatedBudget: 20,
          exposureRoom: 1,
        }),
      ],
      warnings: [],
      etfBaskets: {},
      unvaluedHeldEtf: false,
    };
    const reclampedUnconfirmed = reclampSignalBook(tightenedBook, {
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositions: 5, maxPositionAmount: 100, maxOrderAmount: 20 },
      risk: { maxPosition: 100, maxOrder: 20 },
      holdings: [],
      totalEquity: 10_000,
      availableCash: 10_000,
      balanceConfirmed: false,
    });
    assert.ok(reclampedUnconfirmed.candidates[0].allocatedBudget <= 1);
    assert.ok(reclampedUnconfirmed.candidates[0].exposureRoom <= 1);
  }),
);

test(
  'R3-5. 무코드 발행사 표기 변형: (주) 공백·영문 단명(KT) 매칭 및 유니코드 대시·계열사 접미어(+조사) 오탐 차단 + SignalBook veto 연결',
  withTempStore(async (store) => {
    const daesang = { code: '001680', name: '대상' };
    const kt = { code: '030200', name: 'KT' };
    const hyundai = { code: '005380', name: '현대차' };

    const mustMatch: Array<[string, { code: string; name: string }]> = [
      ['(주) 대상 거래정지', daesang],
      ['주식회사 대상 거래정지', daesang],
      ['대상 (주) 거래정지', daesang],
      ['KT 거래정지 안내', kt],
      ['KT-거래정지 안내', kt],
      // 기존 R2 매칭 5종 유지
      ['대상-거래정지 안내', daesang],
      ['대상 - 상장폐지 실질심사', daesang],
      ['[대상] 거래정지 안내', daesang],
      ['(주)대상 거래정지', daesang],
      ['대상(001680) 거래정지', daesang],
    ];
    for (const [title, cand] of mustMatch) {
      assert.equal(matchesDisclosureItem({ title }, cand), true, `매칭 실패: "${title}" vs ${cand.name}`);
    }

    const mustNotMatch: Array<[string, { code: string; name: string }]> = [
      ['대상–홀딩스 거래정지', daesang],
      ['대상—홀딩스의 거래정지', daesang],
      ['현대차-증권의 거래정지', hyundai],
      ['현대차–증권 거래정지', hyundai],
      ['KTB 거래정지 안내', kt],
      ['KT&G 거래정지 안내', kt],
      ['KTcs 거래정지 안내', kt],
      ['KT-알파 거래정지', kt],
      ['KT–텔레콤 거래정지', kt],
      // 기존 R2 비매칭 5종 유지
      ['상장폐지 대상 기업 발표', daesang],
      ['관리종목 지정 대상 종목 안내', daesang],
      ['매매거래정지 대상 지정 예고', daesang],
      ['대상홀딩스-거래정지 안내', daesang],
      ['현대차증권-거래정지', hyundai],
    ];
    for (const [title, cand] of mustNotMatch) {
      assert.equal(matchesDisclosureItem({ title }, cand), false, `오탐 차단 실패: "${title}" vs ${cand.name}`);
    }

    // SignalBook 통합: '(주) 대상 거래정지', 'KT 거래정지 안내'는 veto=true(예산 0), '대상–홀딩스 거래정지'·'현대차-증권의 거래정지'는 veto=false
    seedMasters(store, [
      { code: '001680', name: '대상', sector: '식품' },
      { code: '030200', name: 'KT', sector: '통신' },
      { code: '005380', name: '현대차', sector: '자동차' },
    ]);
    for (const code of ['001680', '030200', '005380']) {
      store.saveMorningScanSymbol(code, '20261202', 'cal-v1', 'passed', makeKrxTradingBars(code, '20261202', 60));
    }

    const bookVetoed = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-r3-5',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
      extraDisclosures: [
        {
          publisher: 'RSS',
          title: '(주) 대상 거래정지',
          url: 'https://example.com/r3-5/1',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
        {
          publisher: 'RSS',
          title: 'KT 거래정지 안내',
          url: 'https://example.com/r3-5/2',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
        {
          publisher: 'RSS',
          title: '현대차-증권의 거래정지',
          url: 'https://example.com/r3-5/3',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
      ],
    });
    assert.equal(bookVetoed.candidates.find((c) => c.code === '001680')?.vetoed, true);
    assert.equal(bookVetoed.candidates.find((c) => c.code === '001680')?.allocatedBudget, 0);
    assert.equal(bookVetoed.candidates.find((c) => c.code === '030200')?.vetoed, true);
    assert.equal(bookVetoed.candidates.find((c) => c.code === '030200')?.allocatedBudget, 0);
    assert.equal(bookVetoed.candidates.find((c) => c.code === '005380')?.vetoed, false);

    const bookNoFalsePos = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-r3-5',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
      extraDisclosures: [
        {
          publisher: 'RSS',
          title: '대상–홀딩스 거래정지',
          url: 'https://example.com/r3-5/4',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
        {
          publisher: 'RSS',
          title: 'KT-알파 거래정지',
          url: 'https://example.com/r3-5/5',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
      ],
    });
    assert.equal(bookNoFalsePos.candidates.find((c) => c.code === '001680')?.vetoed, false);
    assert.equal(bookNoFalsePos.candidates.find((c) => c.code === '030200')?.vetoed, false);
  }),
);

test('R3-6. 한 잔고 필드가 null이어도 다른 필드가 무효(0/음수/NaN/Infinity)이면 신규 예산 0으로 독립 차단', () => {
  const book: PaperAutopilotSignalBook = {
    day: '2026-12-03',
    inputsHash: 'f'.repeat(64),
    generatedAt: '2026-12-03T00:00:00.000Z',
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    subscribedCodes: ['005930'],
    candidates: [
      makeCandidateStub({
        code: '005930',
        name: '삼성전자',
        sector: '반도체',
        allocatedBudget: 80,
        originalAllocatedBudget: 80,
        exposureRoom: 100,
      }),
    ],
    warnings: [],
    etfBaskets: {},
    unvaluedHeldEtf: false,
  };

  const invalidPartialBalances: Array<[string, number | null, number | null]> = [
    ['(0, null)', 0, null],
    ['(null, NaN)', null, Number.NaN],
    ['(null, -1)', null, -1],
    ['(NaN, null)', Number.NaN, null],
    ['(-10, null)', -10, null],
    ['(Infinity, null)', Number.POSITIVE_INFINITY, null],
  ];
  for (const [label, totalEquity, availableCash] of invalidPartialBalances) {
    const res = reclampSignalBook(book, {
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
      risk: { maxPosition: 100, maxOrder: 80 },
      holdings: [],
      totalEquity,
      availableCash,
    });
    assert.equal(res.candidates[0].allocatedBudget, 0, label);
  }
});

test(
  'R4-B1. executeEntrySignal 구매력 조회 대기 중 ABA 위험 한도 왕복 + 동일 업종 보유 증가로 예산 0 축소 시 KIS /order-cash 매수 0건 차단',
  async (t) => {
    const nowMs = Date.parse('2026-12-03T10:15:00+09:00');
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    const dir = mkdtempSync(join(tmpdir(), 'phase1b-r4-b1-'));
    const store = new Store(join(dir, 'workspace.sqlite'));

    class FakeWs extends EventEmitter {
      sent: string[] = [];
      send(raw: string) {
        this.sent.push(raw);
      }
      pong(_raw: string) {}
      terminate() {
        this.emit('close');
      }
      frame(raw: string) {
        this.emit('message', Buffer.from(raw), false);
      }
    }

    const sockets: FakeWs[] = [];
    let buyingPowerEntered = false;
    let notifyBuyingPowerEntered!: () => void;
    const buyingPowerEnteredPromise = new Promise<void>((r) => {
      notifyBuyingPowerEntered = r;
    });
    let releaseBuyingPower!: () => void;
    const buyingPowerGate = new Promise<void>((r) => {
      releaseBuyingPower = r;
    });
    let orderCashBuyRequests = 0;

    try {
      seedMasters(store, [
        { code: '005930', name: '삼성전자', sector: '반도체' },
        { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      ]);
      store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));
      store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('000660', '20261202', 60));
      store.update((s) => {
        s.risk.maxPosition = 5_000_000;
        s.risk.maxOrder = 2_000_000;
        s.risk.dailyLoss = 300_000;
      });

      const kis = new KisClient(
        {
          key: 'PS_TEST_APP_KEY_1234567890',
          secret: 'PS_TEST_APP_SECRET_1234567890',
          account: '50123456',
          product: '01',
        },
        async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
          if (url.pathname.endsWith('/oauth2/tokenP')) {
            return Response.json({
              access_token: 'tok-r4-b1',
              expires_in: 86400,
              access_token_token_expired: '2026-12-04 00:00:00',
            });
          }
          if (url.pathname.endsWith('/oauth2/Approval')) {
            return Response.json({ approval_key: 'APPROVAL_KEY_R4B1' });
          }
          if (url.pathname.endsWith('/inquire-balance')) {
            return Response.json({
              rt_cd: '0',
              output1: [],
              output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000', prvs_rcdl_excc_amt: '10000000' }],
            });
          }
          if (url.pathname.endsWith('/inquire-daily-ccld')) {
            return Response.json({ rt_cd: '0', output1: [] });
          }
          if (url.pathname.endsWith('/inquire-price')) {
            return Response.json({
              rt_cd: '0',
              output: {
                stck_prpr: '72000',
                prdy_ctrt: '1.25',
                stck_mxpr: '91000',
                stck_llam: '49000',
                aspr_unit: '100',
                temp_stop_yn: 'N',
                acml_vol: '1500000',
                bstp_kor_isnm: '반도체',
                sltr_yn: 'N',
                stck_shrn_iscd: '005930',
              },
            });
          }
          if (url.pathname.endsWith('/inquire-asking-price-exp-ccn')) {
            const output1: Record<string, string> = { aspr_acpt_hour: '101500' };
            for (let i = 1; i <= 10; i++) {
              output1[`askp${i}`] = String(72_000 + (i - 1) * 100);
              output1[`askp_rsqn${i}`] = '50';
              output1[`bidp${i}`] = String(71_900 - (i - 1) * 100);
              output1[`bidp_rsqn${i}`] = '50';
            }
            return Response.json({ rt_cd: '0', output1 });
          }
          if (url.pathname.endsWith('/inquire-psbl-order')) {
            buyingPowerEntered = true;
            notifyBuyingPowerEntered();
            await buyingPowerGate;
            return Response.json({
              rt_cd: '0',
              output: {
                nrcvb_buy_qty: '100',
                nrcvb_buy_amt: '10000000',
                ord_psbl_cash: '10000000',
              },
            });
          }
          if (url.pathname.endsWith('/order-cash')) {
            const tr = new Headers(init?.headers).get('tr_id');
            if (tr === 'VTTC0012U') orderCashBuyRequests++;
            return Response.json({ rt_cd: '0', output: { ODNO: '000001', KRX_FWDG_ORD_ORGNO: '91252' } });
          }
          return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
        },
        0,
        undefined,
        () => nowMs,
      );

      const paper = new PaperBroker(store, kis);
      const realtime = new Realtime(
        store,
        paper,
        {
          approvalKey: 'APPROVAL_KEY_R4B1',
          htsId: 'TEST_HTS_R4B1',
          session: {
            date: '2026-12-03',
            open: '09:00',
            close: '15:30',
            verified: true,
          },
        },
        () => {
          const sock = new FakeWs();
          sockets.push(sock);
          return sock as never;
        },
        () => nowMs,
      );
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
        store.saveMorning(account, {
          id: 'morning-r4-b1',
          day: '2026-12-03',
          createdAt: '2026-12-03T08:30:00.000+09:00',
          cutoff: '2026-12-03T08:30:00.000+09:00',
          cash: 10_000_000,
          equity: 10_000_000,
          holdings: [],
          conclusion: 'R4-B1 장전 기준자산 시드',
          exposureComplete: true,
          universe: 2,
          evaluated: 2,
          watch: [],
          candidates: [],
          retainedCash: 10_000_000,
          dailyLoss: 300_000,
          indicators: [],
          news: [],
          gaps: [],
          approvalBlocked: false,
          approvalBlockReasons: [],
          approvedAt: null,
        });
        store.saveAutopilotBaselineState(account, '2026-12-03', {
          preOpenVerified: true,
          unverified: false,
          reason: null,
          updatedAt: '2026-12-02T23:50:00.000Z',
        });
        store.seedOrRaiseAutopilotBaseline({
          account,
          day: '2026-12-03',
          currentEquity: 10_000_000,
          candidateBaselineEquity: 10_000_000,
          dailyLossLimit: 300_000,
          nowIso: '2026-12-02T23:50:00.000Z',
        });
        const cfg = store.autopilotConfig();
        autopilot.updatePolicy({
          expectedRevision: cfg.revision,
          policy: {
            executionMode: 'live_paper',
            maxPositionAmount: 5_000_000,
            maxOrderAmount: 2_000_000,
          },
        });

        await autopilot.arm({});
        const sock = sockets.at(-1)!;
        assert.ok(sock, 'live_ws 소켓 생성 확인');
        sock.emit('open');
        for (const subCode of autopilot.snapshot().signalBook!.subscribedCodes) {
          sock.frame(JSON.stringify({ header: { tr_id: 'H0STCNT0', tr_key: subCode }, body: { rt_cd: '0' } }));
        }
        sock.frame(
          JSON.stringify({
            header: { tr_id: 'H0STCNI9', tr_key: 'TEST_HTS_R4B1' },
            body: { rt_cd: '0', output: { key: '0123456789abcdef0123456789abcdef', iv: '0123456789abcdef' } },
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(autopilot.snapshot().phase, 'live_ws');

        const initialSamsung = autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '005930')!;
        assert.ok(initialSamsung.allocatedBudget >= 72_000, '초기 삼성전자 배정 예산 확인');

        // 1) 실시간 틱으로 executeEntrySignal 시작 → buyingPower(/inquire-psbl-order)에서 일시 정지
        const row = Array(47).fill('0');
        row[0] = '005930';
        row[1] = '101500';
        row[2] = '72000';
        row[13] = '100000';
        row[33] = '20261203';
        row[35] = 'N';
        sock.frame(`0|H0STCNT0|001|${row.join('^')}`);

        let bpTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            buyingPowerEnteredPromise,
            new Promise<never>((_, reject) => {
              bpTimer = setTimeout(() => {
                const snap = autopilot.snapshot();
                reject(
                  new Error(
                    `buyingPower timeout: phase=${snap.phase}, events=${JSON.stringify(snap.events.slice(0, 10))}`,
                  ),
                );
              }, 1500);
            }),
          ]);
        } finally {
          if (bpTimer !== undefined) clearTimeout(bpTimer);
        }
        assert.equal(buyingPowerEntered, true, '실제 executeEntrySignal -> buyingPower 대기 진입 확인');

        // 2) 대기 중 A→B: 위험 한도 축소 + 동일 업종 SK하이닉스 60주×100,000원(=6,000,000원) 보유 반영 + onRiskUpdated()
        store.update((s) => {
          s.risk.maxPosition = 1_000_000;
        });
        store.replaceAutopilotPositions(account, [
          {
            code: '000660',
            name: 'SK하이닉스',
            kind: 'stock',
            qty: 60,
            sellableQty: 60,
            averagePrice: 100_000,
            currentPrice: 100_000,
            highestPrice: 100_000,
            atrValue: null,
            stopLossPrice: 90_000,
            chandelierStopPrice: null,
            effectiveStopPrice: 90_000,
            takeProfitPrice: 110_000,
            distanceToStopPct: 10,
            entryDay: '2026-12-03',
            carriedOver: false,
            managedByAutopilot: true,
            managedQty: 60,
            updatedAt: new Date(nowMs).toISOString(),
          },
        ]);
        autopilot.onRiskUpdated();
        assert.equal(
          autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '005930')!.allocatedBudget,
          0,
          '동일 업종 보유 초과로 삼성전자 예산 0으로 축소',
        );

        // 3) 대기 중 B→A: 위험 한도를 원래 값(5,000,000)으로 복원 + onRiskUpdated() (ABA 왕복!)
        store.update((s) => {
          s.risk.maxPosition = 5_000_000;
        });
        autopilot.onRiskUpdated();
        assert.equal(
          autopilot.snapshot().signalBook!.candidates.find((c) => c.code === '005930')!.allocatedBudget,
          0,
          'ABA 복원 후에도 동일 업종 6,000,000원 보유 때문에 최신 SignalBook 예산은 여전히 0',
        );

        // 4) buyingPower 응답 재개 후 비동기 진입 종료 대기
        releaseBuyingPower();
        await new Promise((r) => setTimeout(r, 30));
        await autopilot.flushQueue();

        assert.equal(orderCashBuyRequests, 0, 'ABA 위험 세대·최신 예산 축소 감지 시 /order-cash 매수 요청 0건이어야 한다');
        const blockedEvents = autopilot
          .snapshot()
          .events.filter((ev) => ev.kind === 'order_blocked' && ev.code === '005930');
        assert.ok(blockedEvents.length >= 1, '매수 계획 폐기/차단 이벤트가 기록되어야 한다');
      } finally {
        autopilot.close();
        realtime.stop(true);
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'R4-M1. 잔고 미확정(status=error 또는 complete=false) 시 commitSignalBookWithRiskGuard는 기존 영속 SignalBook 예산을 하향 상한으로 적용하고 신규 후보는 0으로 보류한다',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T10:15:00+09:00');
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    store.update((s) => {
      s.risk.maxPosition = 100;
      s.risk.maxOrder = 20;
    });

    const unconfirmedCases: Array<[string, ConnectionState]> = [
      [
        'status=error',
        {
          ...makeConnection({ cash: 10_000, totalEquity: 10_000, positions: [] }),
          status: {
            ...makeConnection().status,
            phase: 'error',
            complete: true,
            error: 'upstream 500',
          },
        },
      ],
      [
        'complete=false',
        {
          ...makeConnection({ cash: 10_000, totalEquity: 10_000, positions: [] }),
          status: {
            ...makeConnection().status,
            phase: 'ready',
            complete: false,
          },
        },
      ],
    ];

    for (const [label, unconfirmedConn] of unconfirmedCases) {
      const kis = new KisClient(
        {
          key: 'PS_TEST_APP_KEY_1234567890',
          secret: 'PS_TEST_APP_SECRET_1234567890',
          account: '50123456',
          product: '01',
        },
        async () => Response.json({ rt_cd: '0', output: [], output1: [], output2: [] }),
        0,
      );
      kis.connection = () => unconfirmedConn;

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
        const existingBook: PaperAutopilotSignalBook = {
          day: '2026-12-03',
          inputsHash: '1'.repeat(64),
          generatedAt: new Date(nowMs).toISOString(),
          midSession: false,
          cautiousMacro: false,
          studioCandidatesUsed: 0,
          subscribedCodes: ['005930'],
          candidates: [
            makeCandidateStub({
              code: '005930',
              name: '삼성전자',
              sector: '반도체',
              allocatedBudget: 1,
              originalAllocatedBudget: 80,
              exposureRoom: 1,
            }),
          ],
          warnings: [],
          etfBaskets: {},
          unvaluedHeldEtf: false,
        };
        store.saveAutopilotSignalBook(
          account,
          '2026-12-03',
          existingBook.inputsHash,
          existingBook,
          new Date(nowMs).toISOString(),
        );

        const candidateBook: PaperAutopilotSignalBook = {
          ...existingBook,
          inputsHash: '2'.repeat(64),
          subscribedCodes: ['005930', '000660'],
          candidates: [
            makeCandidateStub({
              code: '005930',
              name: '삼성전자',
              sector: '반도체',
              allocatedBudget: 80,
              originalAllocatedBudget: 80,
              exposureRoom: 100,
            }),
            makeCandidateStub({
              code: '000660',
              name: 'SK하이닉스',
              sector: '반도체',
              allocatedBudget: 80,
              originalAllocatedBudget: 80,
              exposureRoom: 100,
            }),
          ],
        };

        const currentRev = (autopilot as unknown as {
          observeCurrentRisk(): { observedRev: number };
        }).observeCurrentRisk().observedRev;
        const committed = (autopilot as unknown as {
          commitSignalBookWithRiskGuard(p: {
            account: string;
            day: string;
            candidateBook: PaperAutopilotSignalBook;
            buildPolicy: PaperAutopilotPolicy;
            buildStartRiskRev: number;
            connection: ConnectionState;
            nowIso: string;
          }): PaperAutopilotSignalBook;
        }).commitSignalBookWithRiskGuard({
          account,
          day: '2026-12-03',
          candidateBook,
          buildPolicy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 20 },
          buildStartRiskRev: currentRev,
          connection: unconfirmedConn,
          nowIso: new Date(nowMs + 1_000).toISOString(),
        });

        const persisted = store.autopilotSignalBook(account, '2026-12-03')!.book;
        for (const [tag, book] of [
          ['returned', committed],
          ['persisted', persisted],
        ] as const) {
          const samsung = book.candidates.find((c) => c.code === '005930')!;
          const hynix = book.candidates.find((c) => c.code === '000660')!;
          assert.ok(samsung.allocatedBudget <= 1, `${label}/${tag}: 기존 후보 예산 <= 1 유지`);
          assert.ok(samsung.exposureRoom <= 1, `${label}/${tag}: 기존 후보 exposureRoom <= 1 유지`);
          assert.equal(hynix.allocatedBudget, 0, `${label}/${tag}: 기존 저장본에 없던 신규 후보는 예산 0`);
          assert.equal(hynix.exposureRoom, 0, `${label}/${tag}: 기존 저장본에 없던 신규 후보는 exposureRoom 0`);
        }
      } finally {
        autopilot.close();
        realtime.stop(true);
      }
    }
  }),
);

test(
  'R4-M2. 문자 클래스 하이픈 이스케이프: 가운뎃점(·)·슬래시·쉼표 복수 종목 공시에서 영문 종목명(KT·NAVER) 미탐 0건 및 계열사 오탐 차단 유지',
  withTempStore(async (store) => {
    const kt = { code: '030200', name: 'KT' };
    const naver = { code: '035420', name: 'NAVER' };
    const samsung = { code: '005930', name: '삼성전자' };
    const daesang = { code: '001680', name: '대상' };
    const hyundai = { code: '005380', name: '현대차' };

    const mustMatch: Array<[string, { code: string; name: string }]> = [
      ['삼성전자·KT 거래정지', kt],
      ['삼성전자·KT 거래정지', samsung],
      ['삼성전자·NAVER 거래정지', naver],
      ['KT·삼성전자 거래정지', kt],
      ['삼성전자/KT 거래정지', kt],
      ['삼성전자, KT 거래정지', kt],
    ];
    for (const [title, cand] of mustMatch) {
      assert.equal(matchesDisclosureItem({ title }, cand), true, `미탐 차단 실패: "${title}" vs ${cand.name}`);
    }

    const mustNotMatch: Array<[string, { code: string; name: string }]> = [
      ['대상–홀딩스 거래정지', daesang],
      ['현대차-증권의 거래정지', hyundai],
      ['KTB 거래정지 안내', kt],
      ['KT&G 거래정지 안내', kt],
      ['KT-알파 거래정지', kt],
    ];
    for (const [title, cand] of mustNotMatch) {
      assert.equal(matchesDisclosureItem({ title }, cand), false, `오탐 차단 실패: "${title}" vs ${cand.name}`);
    }

    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '030200', name: 'KT', sector: '통신' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
      { code: '001680', name: '대상', sector: '식품' },
      { code: '005380', name: '현대차', sector: '자동차' },
    ]);
    for (const code of ['005930', '030200', '035420', '001680', '005380']) {
      store.saveMorningScanSymbol(code, '20261202', 'cal-v1', 'passed', makeKrxTradingBars(code, '20261202', 60));
    }

    const book = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-r4-m2',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
      extraDisclosures: [
        {
          publisher: 'RSS',
          title: '삼성전자·KT 거래정지',
          url: 'https://example.com/r4-m2/1',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
        {
          publisher: 'RSS',
          title: '삼성전자·NAVER 거래정지',
          url: 'https://example.com/r4-m2/2',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
        {
          publisher: 'RSS',
          title: '대상–홀딩스 거래정지',
          url: 'https://example.com/r4-m2/3',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
        {
          publisher: 'RSS',
          title: '현대차-증권의 거래정지',
          url: 'https://example.com/r4-m2/4',
          publishedAt: '2026-12-03T08:00:00+09:00',
        },
      ],
    });

    for (const vetoCode of ['005930', '030200', '035420']) {
      const cand = book.candidates.find((c) => c.code === vetoCode)!;
      assert.equal(cand.vetoed, true, `${vetoCode} 가운뎃점 공시 veto=true`);
      assert.equal(cand.allocatedBudget, 0, `${vetoCode} 가운뎃점 공시 예산 0`);
    }
    assert.equal(book.candidates.find((c) => c.code === '001680')!.vetoed, false);
    assert.equal(book.candidates.find((c) => c.code === '005380')!.vetoed, false);
  }),
);

test(
  'R4-m1. live observedAt이 최신이고 lastSuccessAt이 null일 때 구 fallback(보유 0)을 고르지 않고 최신 보유 노출(예산 0)을 유지하며, 시각 불완전 시 보수 병합한다',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T10:16:00+09:00');
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    store.update((s) => {
      s.risk.maxPosition = 100;
      s.risk.maxOrder = 80;
    });

    const liveNewerObservedNullSuccess: ConnectionState = {
      ...makeConnection({
        cash: 10_000,
        totalEquity: 10_000,
        positions: [{ code: '005930', name: '삼성전자', qty: 10, average: 10, price: 10 }],
      }),
      status: {
        ...makeConnection().status,
        phase: 'ready',
        complete: true,
        observedAt: '2026-12-03T01:16:00.000Z',
        lastSuccessAt: null,
      },
    };
    const fallbackOlderZeroHolding: ConnectionState = {
      ...makeConnection({ cash: 10_000, totalEquity: 10_000, positions: [] }),
      status: {
        ...makeConnection().status,
        phase: 'ready',
        complete: true,
        observedAt: '2026-12-03T01:15:00.000Z',
        lastSuccessAt: '2026-12-03T01:15:00.000Z',
      },
    };

    const kis = new KisClient(
      {
        key: 'PS_TEST_APP_KEY_1234567890',
        secret: 'PS_TEST_APP_SECRET_1234567890',
        account: '50123456',
        product: '01',
      },
      async () => Response.json({ rt_cd: '0', output: [], output1: [], output2: [] }),
      0,
    );
    let currentLiveConn = liveNewerObservedNullSuccess;
    kis.connection = () => currentLiveConn;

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
      const candidateBook: PaperAutopilotSignalBook = {
        day: '2026-12-03',
        inputsHash: '9'.repeat(64),
        generatedAt: new Date(nowMs).toISOString(),
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: ['000660'],
        candidates: [
          makeCandidateStub({
            code: '000660',
            name: 'SK하이닉스',
            sector: '반도체',
            allocatedBudget: 80,
            originalAllocatedBudget: 80,
            exposureRoom: 100,
          }),
        ],
        warnings: [],
        etfBaskets: {},
        unvaluedHeldEtf: false,
        constituentSectors: { '005930': '반도체', '000660': '반도체' },
      };

      const rev = (autopilot as unknown as {
        observeCurrentRisk(): { observedRev: number };
      }).observeCurrentRisk().observedRev;
      const commit = (fallbackConn: ConnectionState) =>
        (autopilot as unknown as {
          commitSignalBookWithRiskGuard(p: {
            account: string;
            day: string;
            candidateBook: PaperAutopilotSignalBook;
            buildPolicy: PaperAutopilotPolicy;
            buildStartRiskRev: number;
            connection: ConnectionState;
            nowIso: string;
          }): PaperAutopilotSignalBook;
        }).commitSignalBookWithRiskGuard({
          account,
          day: '2026-12-03',
          candidateBook,
          buildPolicy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
          buildStartRiskRev: rev,
          connection: fallbackConn,
          nowIso: new Date(nowMs).toISOString(),
        });

      // (1) live observedAt 최신(lastSuccessAt=null, 10×10) vs fallback 구 lastSuccessAt(보유 0) → 예산 0 유지
      const res1 = commit(fallbackOlderZeroHolding);
      assert.equal(res1.candidates[0].allocatedBudget, 0);
      assert.equal(store.autopilotSignalBook(account, '2026-12-03')!.book.candidates[0].allocatedBudget, 0);

      // (2) 양쪽 시각 불완전(파싱 불가) 시 보수 병합 → live 보유 0 / fallback 보유 10×10 이어도 더 큰 노출(100) 채택해 예산 0
      currentLiveConn = {
        ...makeConnection({ cash: 10_000, totalEquity: 10_000, positions: [] }),
        status: {
          ...makeConnection().status,
          phase: 'ready',
          complete: true,
          observedAt: '',
          lastSuccessAt: null,
        },
      };
      const fallbackNoTsWithHolding: ConnectionState = {
        ...makeConnection({
          cash: 10_000,
          totalEquity: 10_000,
          positions: [{ code: '005930', name: '삼성전자', qty: 10, average: 10, price: 10 }],
        }),
        status: {
          ...makeConnection().status,
          phase: 'ready',
          complete: true,
          observedAt: '',
          lastSuccessAt: null,
        },
      };
      const res2 = commit(fallbackNoTsWithHolding);
      assert.equal(res2.candidates[0].allocatedBudget, 0);
      assert.equal(store.autopilotSignalBook(account, '2026-12-03')!.book.candidates[0].allocatedBudget, 0);
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

test(
  'R4-m2. 당일 SignalBook 부재 시 onRiskUpdated는 저장 0회이므로 반영 세대를 올리지 않고 pending을 유지하며, 이후 SignalBook 실제 저장 성공 시 해제된다',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T10:15:00+09:00');
    seedMasters(store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
    store.update((s) => {
      s.risk.maxPosition = 100;
      s.risk.maxOrder = 20;
    });

    const kis = new KisClient(
      {
        key: 'PS_TEST_APP_KEY_1234567890',
        secret: 'PS_TEST_APP_SECRET_1234567890',
        account: '50123456',
        product: '01',
      },
      async () => Response.json({ rt_cd: '0', output: [], output1: [], output2: [] }),
      0,
    );
    const confirmedConn = makeConnection({ cash: 10_000, totalEquity: 10_000, positions: [] });
    kis.connection = () => confirmedConn;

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
      assert.equal(store.autopilotSignalBook(account, '2026-12-03'), null);

      const origSave = store.saveAutopilotSignalBook.bind(store);
      let saveCalls = 0;
      store.saveAutopilotSignalBook = (...args: Parameters<typeof origSave>) => {
        saveCalls++;
        return origSave(...args);
      };

      // 1) 당일 SignalBook 미생성 상태에서 onRiskUpdated() 호출 → 저장 0회, 예외 없음, pending=true 유지!
      autopilot.onRiskUpdated();
      assert.equal(saveCalls, 0, 'SignalBook이 없으므로 DB 저장 호출은 0회');
      assert.equal(autopilot.isRiskReclampPending(), true, '저장 0회 상태에서는 appliedRiskRevision이 올라가지 않아 pending=true 유지');

      // 2) SignalBook 부재 상태에서는 ensureRiskReclampCurrentOrBlock도 false 반환하며 pending 유지
      const guardRes = (autopilot as unknown as {
        ensureRiskReclampCurrentOrBlock(acc: string, d: string): boolean;
      }).ensureRiskReclampCurrentOrBlock(account, '2026-12-03');
      assert.equal(guardRes, false);
      assert.equal(saveCalls, 0);
      assert.equal(autopilot.isRiskReclampPending(), true);

      // 3) 이후 SignalBook이 실제로 커밋·저장되면 최신 한도(20)로 반영되고 pending=false로 전환!
      const candidateBook: PaperAutopilotSignalBook = {
        day: '2026-12-03',
        inputsHash: 'a'.repeat(64),
        generatedAt: new Date(nowMs).toISOString(),
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: ['005930'],
        candidates: [
          makeCandidateStub({
            code: '005930',
            name: '삼성전자',
            sector: '반도체',
            allocatedBudget: 80,
            originalAllocatedBudget: 80,
            exposureRoom: 100,
          }),
        ],
        warnings: [],
        etfBaskets: {},
        unvaluedHeldEtf: false,
      };
      const obsRev = (autopilot as unknown as {
        observeCurrentRisk(): { observedRev: number };
      }).observeCurrentRisk().observedRev;
      const committed = (autopilot as unknown as {
        commitSignalBookWithRiskGuard(p: {
          account: string;
          day: string;
          candidateBook: PaperAutopilotSignalBook;
          buildPolicy: PaperAutopilotPolicy;
          buildStartRiskRev: number;
          connection: ConnectionState;
          nowIso: string;
        }): PaperAutopilotSignalBook;
      }).commitSignalBookWithRiskGuard({
        account,
        day: '2026-12-03',
        candidateBook,
        buildPolicy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 },
        buildStartRiskRev: obsRev,
        connection: confirmedConn,
        nowIso: new Date(nowMs + 1_000).toISOString(),
      });

      assert.equal(saveCalls, 1, '실제 SignalBook 영속 저장 1회 수행');
      assert.equal(committed.candidates[0].allocatedBudget, 20);
      assert.equal(autopilot.isRiskReclampPending(), false, '실제 영속 저장 성공 후 pending 해제');
      store.saveAutopilotSignalBook = origSave;
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

test(
  'R5-M1. 당일 기존 신호북 행이 없을 때 arm() 첫 저장 직전 잔고가 error 또는 complete=false로 저하되면 반환·영속 모든 후보의 budget과 exposureRoom을 0으로 제한한다',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T10:15:00+09:00');
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    store.saveMorningScanSymbol('069500', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('069500', '20261202', 60));
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202', 60));
    store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('000660', '20261202', 60));
    store.update((s) => {
      s.risk.maxPosition = 3_000_000;
      s.risk.maxOrder = 1_000_000;
    });

    for (const degradeMode of ['error', 'incomplete'] as const) {
      let etfEntered!: () => void;
      const etfEnteredPromise = new Promise<void>((r) => {
        etfEntered = r;
      });
      let releaseEtf!: () => void;
      const etfGate = new Promise<void>((r) => {
        releaseEtf = r;
      });

      const kis = new KisClient(
        {
          key: 'PS_TEST_APP_KEY_1234567890',
          secret: 'PS_TEST_APP_SECRET_1234567890',
          account: degradeMode === 'error' ? '50123451' : '50123452',
          product: '01',
        },
        async (input) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
          if (url.pathname.endsWith('/oauth2/tokenP')) {
            return Response.json({
              access_token: `tok-r5-m1-${degradeMode}`,
              expires_in: 86400,
              access_token_token_expired: '2026-12-04 00:00:00',
            });
          }
          if (url.pathname.endsWith('/inquire-balance')) {
            return Response.json({
              rt_cd: '0',
              output1: [],
              output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000', prvs_rcdl_excc_amt: '10000000' }],
            });
          }
          if (url.pathname.endsWith('/inquire-daily-ccld')) {
            return Response.json({ rt_cd: '0', output1: [] });
          }
          if (url.pathname.endsWith('/inquire-component-stock-price')) {
            etfEntered();
            await etfGate;
            return Response.json({
              rt_cd: '0',
              output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100.0' }],
            });
          }
          return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
        },
        0,
        undefined,
        () => nowMs,
      );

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
        assert.equal(store.autopilotSignalBook(account, '2026-12-03'), null, `${degradeMode}: 당일 기존 신호북 없음`);
        store.saveAutopilotBaselineState(account, '2026-12-03', {
          preOpenVerified: true,
          unverified: false,
          reason: null,
          updatedAt: '2026-12-02T23:50:00.000Z',
        });
        store.seedOrRaiseAutopilotBaseline({
          account,
          day: '2026-12-03',
          currentEquity: 10_000_000,
          candidateBaselineEquity: 10_000_000,
          dailyLossLimit: 300_000,
          nowIso: '2026-12-02T23:50:00.000Z',
        });

        const armPromise = autopilot.arm({});
        await etfEnteredPromise;

        // 첫 저장 직전 실시간 연결 잔고가 error 또는 complete=false로 저하
        const degradedConn: ConnectionState = {
          ...kis.connection(),
          status: {
            ...kis.connection().status,
            phase: degradeMode === 'error' ? 'error' : 'ready',
            complete: degradeMode === 'error' ? true : false,
            ...(degradeMode === 'error' ? { error: 'injected balance error before first commit' } : {}),
          },
        };
        kis.connection = () => degradedConn;
        releaseEtf();

        const armedSnap = await armPromise;
        const persisted = store.autopilotSignalBook(account, '2026-12-03')!.book;
        for (const [tag, book] of [
          ['returned', armedSnap.signalBook!],
          ['persisted', persisted],
        ] as const) {
          assert.ok(book.candidates.length >= 2, `${degradeMode}/${tag}: 후보 2개 이상 존재`);
          for (const cand of book.candidates) {
            assert.equal(cand.allocatedBudget, 0, `${degradeMode}/${tag}/${cand.code}: 미확정 첫 저장 예산 === 0`);
            assert.equal(cand.exposureRoom, 0, `${degradeMode}/${tag}/${cand.code}: 미확정 첫 저장 exposureRoom === 0`);
          }
        }
      } finally {
        autopilot.close();
        realtime.stop(true);
      }
    }
  }),
);

test(
  'R5-M2. 세 출처(local·live·fallback) 포지션 병합은 평가액 단조성(>= maxValuedExposure)과 unvalued OR 보존을 항상 보장한다',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T10:15:00+09:00');
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    store.update((s) => {
      s.risk.maxPosition = 100;
      s.risk.maxOrder = 80;
    });

    const kis = new KisClient(
      {
        key: 'PS_TEST_APP_KEY_1234567890',
        secret: 'PS_TEST_APP_SECRET_1234567890',
        account: '50123456',
        product: '01',
      },
      async () => Response.json({ rt_cd: '0', output: [], output1: [], output2: [] }),
      0,
    );
    let liveConn: ConnectionState = makeConnection({ cash: 10_000, totalEquity: 10_000, positions: [] });
    kis.connection = () => liveConn;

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

    const makeLocalPos = (qty: number, price: number | null, averagePrice: number) => ({
      code: '005930',
      name: '삼성전자',
      kind: 'stock' as const,
      qty,
      sellableQty: qty,
      averagePrice,
      currentPrice: price,
      highestPrice: price ?? averagePrice,
      atrValue: null,
      stopLossPrice: 0,
      chandelierStopPrice: null,
      effectiveStopPrice: 0,
      takeProfitPrice: 1000,
      distanceToStopPct: null,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: qty,
      updatedAt: new Date(nowMs).toISOString(),
    });

    try {
      const account = kis.accountFingerprint();
      const baseBook: PaperAutopilotSignalBook = {
        day: '2026-12-03',
        inputsHash: '5'.repeat(64),
        generatedAt: new Date(nowMs).toISOString(),
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: ['000660'],
        candidates: [
          makeCandidateStub({
            code: '000660',
            name: 'SK하이닉스',
            sector: '반도체',
            allocatedBudget: 80,
            originalAllocatedBudget: 80,
            exposureRoom: 100,
          }),
        ],
        warnings: [],
        etfBaskets: {},
        unvaluedHeldEtf: false,
        constituentSectors: { '005930': '반도체', '000660': '반도체' },
      };

      const helper = autopilot as unknown as {
        buildReclampOptions(
          acc: string,
          d: string,
          book: PaperAutopilotSignalBook,
          policy: PaperAutopilotPolicy,
          connOverride?: ConnectionState,
        ): {
          holdings: Array<{ code: string; value: number; unvalued?: boolean }>;
          balanceConfirmed: boolean;
        } & Parameters<typeof reclampSignalBook>[1];
        observeCurrentRisk(): { observedRev: number };
        commitSignalBookWithRiskGuard(p: {
          account: string;
          day: string;
          candidateBook: PaperAutopilotSignalBook;
          buildPolicy: PaperAutopilotPolicy;
          buildStartRiskRev: number;
          connection: ConnectionState;
          nowIso: string;
        }): PaperAutopilotSignalBook;
      };
      const policy100 = { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 100, maxOrderAmount: 80 };

      // (1) local(10×10=100) + live(1×1=1, error) + fallback(1×가격없음) → 노출 >= 100 & unvalued=true, 같은 업종 후보 반환·저장 모두 budget=0, exposureRoom=0
      store.replaceAutopilotPositions(account, [makeLocalPos(10, 10, 10)]);
      liveConn = {
        ...makeConnection({
          cash: 10_000,
          totalEquity: 10_000,
          positions: [{ code: '005930', name: '삼성전자', qty: 1, average: 1, price: 1 }],
        }),
        status: { ...makeConnection().status, phase: 'error', complete: true, error: 'err' },
      };
      const fallbackUnvalued1: ConnectionState = makeConnection({
        cash: 10_000,
        totalEquity: 10_000,
        positions: [{ code: '005930', name: '삼성전자', qty: 1, average: 0, price: null }],
      });
      const opts1 = helper.buildReclampOptions(account, '2026-12-03', baseBook, policy100, fallbackUnvalued1);
      const h1 = opts1.holdings.find((h) => h.code === '005930')!;
      assert.ok(h1.value >= 100, `케이스1 노출은 >= 100이어야 한다 (actual=${h1.value})`);
      assert.equal(h1.unvalued, true, '케이스1 가격 없는 fallback 출처의 unvalued=true가 보존되어야 한다');

      store.saveAutopilotSignalBook(account, '2026-12-03', baseBook.inputsHash, baseBook, new Date(nowMs).toISOString());
      const committed1 = helper.commitSignalBookWithRiskGuard({
        account,
        day: '2026-12-03',
        candidateBook: baseBook,
        buildPolicy: policy100,
        buildStartRiskRev: helper.observeCurrentRisk().observedRev,
        connection: fallbackUnvalued1,
        nowIso: new Date(nowMs + 1_000).toISOString(),
      });
      const persisted1 = store.autopilotSignalBook(account, '2026-12-03')!.book;
      for (const [tag, b] of [
        ['returned', committed1],
        ['persisted', persisted1],
      ] as const) {
        assert.equal(b.candidates[0].allocatedBudget, 0, `케이스1/${tag}: budget=0`);
        assert.equal(b.candidates[0].exposureRoom, 0, `케이스1/${tag}: exposureRoom=0`);
      }

      // (2) local(10×10=100) + live(1×1=1, error) + fallback(1×5=5) → 노출 100, 예산 0
      const fallbackValued5: ConnectionState = makeConnection({
        cash: 10_000,
        totalEquity: 10_000,
        positions: [{ code: '005930', name: '삼성전자', qty: 1, average: 5, price: 5 }],
      });
      const opts2 = helper.buildReclampOptions(account, '2026-12-03', baseBook, policy100, fallbackValued5);
      const h2 = opts2.holdings.find((h) => h.code === '005930')!;
      assert.equal(h2.value, 100, '케이스2 확정 노출은 100이어야 한다');
      assert.equal(Boolean(h2.unvalued), false);
      const reclamped2 = reclampSignalBook(baseBook, opts2);
      assert.equal(reclamped2.candidates[0].allocatedBudget, 0);
      assert.equal(reclamped2.candidates[0].exposureRoom, 0);

      // (3) local(1×10=10) + live(1×10=10, error) + fallback(5×가격없음) (업종 한도 100) → unvalued=true 차단, 예산 0
      store.replaceAutopilotPositions(account, [makeLocalPos(1, 10, 10)]);
      liveConn = {
        ...makeConnection({
          cash: 10_000,
          totalEquity: 10_000,
          positions: [{ code: '005930', name: '삼성전자', qty: 1, average: 10, price: 10 }],
        }),
        status: { ...makeConnection().status, phase: 'error', complete: true, error: 'err' },
      };
      const fallbackUnvalued5: ConnectionState = makeConnection({
        cash: 10_000,
        totalEquity: 10_000,
        positions: [{ code: '005930', name: '삼성전자', qty: 5, average: 0, price: null }],
      });
      const opts3 = helper.buildReclampOptions(account, '2026-12-03', baseBook, policy100, fallbackUnvalued5);
      const h3 = opts3.holdings.find((h) => h.code === '005930')!;
      assert.ok(h3.value >= 10, `케이스3 노출 >= 10 (actual=${h3.value})`);
      assert.equal(h3.unvalued, true, '케이스3 unvalued=true 보존');
      const reclamped3 = reclampSignalBook(baseBook, opts3);
      assert.equal(reclamped3.candidates[0].allocatedBudget, 0);
      assert.equal(reclamped3.candidates[0].exposureRoom, 0);

      // (4) 단조성 검증: local(10×10=100) 단독(업종 한도 200) 대비 어떤 fallback을 추가해도 노출 >= 100, 예산 <= 단독 예산
      store.update((s) => {
        s.risk.maxPosition = 200;
        s.risk.maxOrder = 150;
      });
      const policy200 = { ...DEFAULT_PAPER_AUTOPILOT_POLICY, maxPositionAmount: 200, maxOrderAmount: 150 };
      const book200: PaperAutopilotSignalBook = {
        ...baseBook,
        candidates: [
          makeCandidateStub({
            code: '000660',
            name: 'SK하이닉스',
            sector: '반도체',
            allocatedBudget: 150,
            originalAllocatedBudget: 150,
            exposureRoom: 200,
          }),
        ],
      };
      store.replaceAutopilotPositions(account, [makeLocalPos(10, 10, 10)]);
      liveConn = {
        ...makeConnection({ cash: 10_000, totalEquity: 10_000, positions: [] }),
        status: { ...makeConnection().status, phase: 'ready', complete: true, observedAt: '', lastSuccessAt: null },
      };
      const soloOpts = helper.buildReclampOptions(account, '2026-12-03', book200, policy200);
      const soloExposure = soloOpts.holdings.find((h) => h.code === '005930')!.value;
      const soloBudget = reclampSignalBook(book200, soloOpts).candidates[0].allocatedBudget;
      assert.equal(soloExposure, 100);
      assert.equal(soloBudget, 100);

      const fallbackVariants: Array<[string, { qty: number; price: number | null; average: number }]> = [
        ['가격없음·소량', { qty: 1, price: null, average: 0 }],
        ['가격없음·대량', { qty: 20, price: null, average: 0 }],
        ['저가·소량(1×1)', { qty: 1, price: 1, average: 1 }],
        ['저가·소량(1×5)', { qty: 1, price: 5, average: 5 }],
        ['저가·대량(20×1)', { qty: 20, price: 1, average: 1 }],
        ['고가·소량(1×50)', { qty: 1, price: 50, average: 50 }],
        ['고가·대량(20×50)', { qty: 20, price: 50, average: 50 }],
      ];
      for (const [label, pos] of fallbackVariants) {
        const fbConn: ConnectionState = {
          ...makeConnection({
            cash: 10_000,
            totalEquity: 10_000,
            positions: [{ code: '005930', name: '삼성전자', qty: pos.qty, average: pos.average, price: pos.price }],
          }),
          status: { ...makeConnection().status, phase: 'ready', complete: true, observedAt: '', lastSuccessAt: null },
        };
        const mergedOpts = helper.buildReclampOptions(account, '2026-12-03', book200, policy200, fbConn);
        const mergedHolding = mergedOpts.holdings.find((h) => h.code === '005930')!;
        const mergedBudget = reclampSignalBook(book200, mergedOpts).candidates[0].allocatedBudget;
        assert.ok(
          mergedHolding.value >= soloExposure,
          `단조성(${label}): 노출 ${mergedHolding.value} >= ${soloExposure}`,
        );
        assert.ok(
          mergedBudget <= soloBudget,
          `단조성(${label}): 예산 ${mergedBudget} <= ${soloBudget}`,
        );
      }
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

// ============================================================================
// #458. SignalBook 미보유(!holding) 6종 상태성 sell(-1) 중립화 · 보유 rule_exit 보존 · 스튜디오 단일 규칙 경로 정렬
// ============================================================================

/** 지정 KRX 거래일 시퀀스에 OHLCV 픽스처를 결합해 StoredBar[]를 생성한다. */
function attachKrxDates(
  code: string,
  endDateCompact: string,
  ohlcv: ReadonlyArray<{ open: number; high: number; low: number; close: number; volume: number }>,
): StoredBar[] {
  const dates: string[] = [];
  let cursor = endDateCompact;
  for (let guard = 0; guard < ohlcv.length * 4 + 60 && dates.length < ohlcv.length; guard++) {
    if (isKrxTradingDay(isoDay(cursor))) dates.push(cursor);
    cursor = addDays(cursor, -1);
  }
  dates.reverse();
  return ohlcv.map((b, idx) => ({
    code,
    date: dates[idx]!,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    adjustment: 'raw',
    source: 'kis-rest',
    collectedAt: '2026-12-02T10:00:00.000Z',
  }));
}

/** 규칙별 실제 buy/sell 시그널을 발생시키는 OHLCV 시계열을 생성한다. */
function makeRuleSignalFixture(
  code: string,
  rule: StrategyRule,
  endDateCompact = '20261202',
): { buyBars: StoredBar[]; sellBars: StoredBar[] } {
  const bar = (close: number, volume = 100_000) => ({
    open: close - 1,
    high: close + 1,
    low: close - 1,
    close,
    volume,
  });
  const count = warmup(rule);
  const history = Array.from({ length: count - 1 }, () => bar(100));
  let buy = bar(120);
  let sell = bar(80);

  switch (rule.kind) {
    case 'adx_dmi_trend':
      for (let i = 0; i < 5; i++) history[count - 6 + i] = bar(101 + i);
      break;
    case 'bollinger_squeeze':
      buy = bar(120, 130_000);
      break;
    case 'bollinger_percent_b':
      history[count - 2] = bar(70);
      buy = bar(72);
      sell = bar(120);
      break;
    case 'low_volume_pullback':
      history.forEach((_, i) => {
        history[i] = bar(50 + i);
      });
      for (let i = 1; i <= 3; i++) history[count - 1 - i] = bar(101, 40_000);
      break;
    case 'disparity_reversion':
      buy = bar(80);
      sell = bar(101);
      break;
    case 'donchian_breakout':
      buy = bar(120, 200_000);
      sell = bar(80);
      break;
    case 'ma_crossover': {
      // 직전 봉까지 상승(fast >= slow) 후 마지막 봉 급락으로 데드크로스(sell), 반대로 하락 후 급등으로 골든크로스(buy)
      const upHist = Array.from({ length: count - 1 }, (_, i) => bar(100 + i * 2));
      const downHist = Array.from({ length: count - 1 }, (_, i) => bar(200 - i * 2));
      return {
        buyBars: attachKrxDates(code, endDateCompact, [...downHist, bar(500, 200_000)]),
        sellBars: attachKrxDates(code, endDateCompact, [...upHist, bar(10)]),
      };
    }
    case 'ttm_squeeze':
    case 'macd_momentum':
    default:
      break;
  }

  return {
    buyBars: attachKrxDates(code, endDateCompact, [...history, buy]),
    sellBars: attachKrxDates(code, endDateCompact, [...history, sell]),
  };
}

test('#458-1. 6종 상태성 규칙 각각 미보유(!holding) 중립화(vote=0, buy=+1 불변) 및 보유 청산(sell=-1) 보존 검증', () => {
  const statefulKinds = [
    'bollinger_percent_b',
    'disparity_reversion',
    'adx_dmi_trend',
    'bollinger_squeeze',
    'ttm_squeeze',
    'low_volume_pullback',
  ] as const;

  assert.equal(FLAT_NEUTRALIZE_STATEFUL_SELL_RULES.size, 6, '상태성 중립화 규칙 집합은 정확히 6종이어야 한다');
  for (const kind of statefulKinds) {
    assert.equal(FLAT_NEUTRALIZE_STATEFUL_SELL_RULES.has(kind), true, `${kind} 포함 확인`);
  }

  const holding: Holding = { barsHeld: 3, entryPrice: 100 };

  for (const kind of statefulKinds) {
    const rule = STRATEGY_CATALOG[kind].presets.basic;
    const { buyBars, sellBars } = makeRuleSignalFixture('005930', rule);

    // 1) shared/strategy-rules.ts 원천 계약 불변 확인(미보유에서도 sell/buy 원시 시그널 생성)
    assert.equal(evaluateClose(buyBars, rule, undefined).signal, 'buy', `${kind} 원시 buy 확인`);
    assert.equal(evaluateClose(sellBars, rule, undefined).signal, 'sell', `${kind} 원시 sell 확인`);

    // 2) 단일 공용 중립화 헬퍼 검증
    assert.equal(
      resolveSignalBookRuleVote(kind, { signal: 'sell', reason: '원시 매도' }, undefined).vote,
      0,
      `${kind} 공용 헬퍼 미보유 sell → 0`,
    );
    assert.equal(
      resolveSignalBookRuleVote(kind, { signal: 'buy', reason: '원시 매수' }, undefined).vote,
      1,
      `${kind} 공용 헬퍼 미보유 buy → +1`,
    );
    assert.equal(
      resolveSignalBookRuleVote(kind, { signal: 'sell', reason: '원시 매도' }, holding).vote,
      -1,
      `${kind} 공용 헬퍼 보유 sell → -1`,
    );

    // 3) evaluateSafeRule 경유 검증: 미보유 sell=0, 미보유 buy=+1, 보유 sell=-1
    const flatSell = evaluateSafeRule(sellBars, rule, undefined);
    assert.equal(flatSell.vote, 0, `${kind} evaluateSafeRule 미보유 sell 중립화(0)`);

    const flatBuy = evaluateSafeRule(buyBars, rule, undefined);
    assert.equal(flatBuy.vote, 1, `${kind} evaluateSafeRule 미보유 buy(+1) 불변`);

    const heldSell = evaluateSafeRule(sellBars, rule, holding);
    assert.equal(heldSell.vote, -1, `${kind} evaluateSafeRule 보유 청산 sell(-1) 보존`);
  }
});

test('#458-2. 비대상 전략 규칙 3종(donchian_breakout, ma_crossover, macd_momentum) 및 morning_20d 하향 돌파 필터 미보유(!holding) -1 유지·정책 옵션 검증', () => {
  const nonTargetRuleKinds = ['donchian_breakout', 'ma_crossover', 'macd_momentum'] as const;

  for (const kind of nonTargetRuleKinds) {
    assert.equal(FLAT_NEUTRALIZE_STATEFUL_SELL_RULES.has(kind), false, `${kind}는 중립화 비대상`);
    const rule = STRATEGY_CATALOG[kind].presets.basic;
    const { sellBars } = makeRuleSignalFixture('005930', rule);

    assert.equal(evaluateClose(sellBars, rule, undefined).signal, 'sell', `${kind} 원시 sell 확인`);
    assert.equal(
      resolveSignalBookRuleVote(kind, { signal: 'sell', reason: '하락 이벤트' }, undefined).vote,
      -1,
      `${kind} 공용 헬퍼 미보유 -1 유지`,
    );
    assert.equal(
      evaluateSafeRule(sellBars, rule, undefined).vote,
      -1,
      `${kind} evaluateSafeRule 미보유 -1 유지`,
    );
  }

  // morning_20d 단독 -1 검증: 10일 저점(donchian exitLookback=10)은 깨지 않되 직전 5일 저점(low5)만 하향 이탈
  const ohlcv: Array<{ open: number; high: number; low: number; close: number; volume: number }> = [];
  for (let i = 0; i < 65; i++) {
    ohlcv.push({ open: 10_000, high: 10_200, low: 9_800, close: 10_000, volume: 100_000 });
  }
  // 8봉 전(10일 윈도우 내, 5일 윈도우 밖)에 더 낮은 저점(9,000)을 배치해 donchian_breakout sell 방지
  ohlcv[ohlcv.length - 8] = { open: 9_500, high: 9_600, low: 9_000, close: 9_500, volume: 100_000 };
  // 직전 5봉 저점은 9,800, 마지막 봉 종가를 9,700으로 마감(9,000 < 9,700 <= 9,800)
  ohlcv.push({ open: 9_900, high: 9_950, low: 9_650, close: 9_700, volume: 100_000 });
  const morning20dBars = attachKrxDates('005930', '20261202', ohlcv);

  assert.equal(
    evaluateClose(morning20dBars, STRATEGY_CATALOG.donchian_breakout.presets.basic, undefined).signal,
    'hold',
    'donchian_breakout은 미발동(hold) 상태여야 morning_20d 단독 검증이 성립한다',
  );
  const fam = evaluateDecorrelatedFamilies(morning20dBars, undefined);
  assert.equal(fam.breakout, -1, 'morning_20d 직전 5일 저가 이탈은 미보유에서도 breakout=-1 유지');
  assert.ok(
    fam.reasons.some((r) => r.includes('[돌파:morning_20d] 직전 5일 저가 하향 이탈')),
    'morning_20d 이탈 사유 기록 확인',
  );
  const famNeutralOpt = evaluateDecorrelatedFamilies(morning20dBars, undefined, {
    neutralizeFlatMorning20dBreakdown: true,
  });
  assert.equal(famNeutralOpt.breakout, 0, '명시 정책 옵션 활성 시 미보유 morning_20d 하향 이탈 중립화');
  assert.equal(
    evaluateDecorrelatedFamilies(morning20dBars, { barsHeld: 3, entryPrice: 10_000 }, { neutralizeFlatMorning20dBreakdown: true }).breakout,
    -1,
    '보유 중에는 정책 옵션과 무관하게 morning_20d -1 유지',
  );
});

test(
  '#458-3. 보유(holding) 청산 totalScore<=-2 및 rule_exit 100% 보존 + 미보유 반등 상쇄 해소 통합 검증',
  withTempStore(async (store) => {
    // 1) 완만 지속 하락 시계열: 이벤트형 크로스(ma_crossover/macd_momentum)와 이격도 과매도(disparity_reversion)는 모두 hold이지만
    //    상태성 청산 규칙(adx_dmi_trend, bollinger_squeeze, ttm_squeeze, low_volume_pullback)이 모두 sell 발동
    const bearOhlcv = Array.from({ length: 70 }, (_, i) => {
      const close = 100_000 - i * 200;
      return { open: close + 100, high: close + 200, low: close - 150, close, volume: 100_000 };
    });
    // 직전 4봉 전 저점만 더 낮게 배치해 마지막 봉이 donchian/morning_20d 하락 표 없이도
    // 순수 상태성 청산 규칙만으로 보유 totalScore <= -2를 충족하도록 구성한다.
    const lowRef = bearOhlcv.at(-1)!.close - 2_000;
    bearOhlcv[bearOhlcv.length - 4] = {
      ...bearOhlcv[bearOhlcv.length - 4]!,
      low: lowRef,
    };
    const bearBars = attachKrxDates('005930', '20261202', bearOhlcv);
    const holding: Holding = { barsHeld: 5, entryPrice: 90_000 };

    const famHeld = evaluateDecorrelatedFamilies(bearBars, holding);
    const heldScore = famHeld.trend + famHeld.squeeze + famHeld.meanReversion + famHeld.breakout;
    assert.equal(famHeld.trend, -1, '보유 중 adx_dmi_trend sell → trend=-1 보존');
    assert.equal(famHeld.squeeze, -1, '보유 중 bollinger_squeeze/ttm_squeeze sell → squeeze=-1 보존');
    assert.equal(famHeld.meanReversion, -1, '보유 중 low_volume_pullback sell → meanReversion=-1 보존');
    assert.ok(heldScore <= -2, `보유 중 rule_exit 기준(totalScore <= -2) 100% 보존 (actual=${heldScore})`);

    const famFlat = evaluateDecorrelatedFamilies(bearBars, undefined);
    assert.equal(famFlat.trend, 0, '미보유 시 상태성 adx_dmi_trend sell 중립화(trend=0)');
    assert.equal(famFlat.squeeze, 0, '미보유 시 상태성 bollinger_squeeze/ttm_squeeze sell 중립화(squeeze=0)');
    assert.equal(famFlat.meanReversion, 0, '미보유 시 상태성 low_volume_pullback sell 중립화(meanReversion=0)');

    // 2) buildAutopilotSignalBook 통합 검증: 동일 약세 봉에서 보유 계좌는 totalScore<=-2(rule_exit 조건 충족), 미보유는 0
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '068270', name: '셀트리온', sector: '바이오' },
    ]);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', bearBars);

    // 3) #458 실측 반등 상쇄 해소 시나리오: disparity_reversion(buy=+1)과 ttm_squeeze(sell) 공존 시
    //    과거에는 squeeze=-1 상쇄로 totalScore=0이었으나 중립화 후 squeeze=0, totalScore=+1로 진입 가능
    const reboundOhlcv = Array.from({ length: 69 }, () => ({
      open: 100_000,
      high: 100_500,
      low: 99_500,
      close: 100_000,
      volume: 100_000,
    }));
    // 마지막 봉: 20일 이격도 급락 후 하단 반등 마감(disparity_reversion buy) + ttm_squeeze/bollinger_squeeze sell 동시 성립
    reboundOhlcv.push({ open: 89_000, high: 91_000, low: 88_000, close: 90_000, volume: 100_000 });
    // 직전 10일 안에 87,000 저점을 넣어 donchian/morning_20d 하락 표를 배제하고 순수 상태성 상쇄만 격리
    reboundOhlcv[reboundOhlcv.length - 4] = {
      open: 99_500,
      high: 100_000,
      low: 87_000,
      close: 99_500,
      volume: 100_000,
    };
    const reboundBars = attachKrxDates('068270', '20261202', reboundOhlcv);
    assert.equal(
      evaluateClose(reboundBars, STRATEGY_CATALOG.disparity_reversion.presets.basic, undefined).signal,
      'buy',
      '반등 후보에서 disparity_reversion 원시 buy(+1) 확인',
    );
    assert.equal(
      evaluateClose(reboundBars, STRATEGY_CATALOG.ttm_squeeze.presets.basic, undefined).signal,
      'sell',
      '반등 후보에서 ttm_squeeze 원시 sell 확인',
    );
    store.saveMorningScanSymbol('068270', '20261202', 'cal-v1', 'passed', reboundBars);

    const bookHeld = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-issue458-held',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection({
        positions: [{ code: '005930', name: '삼성전자', qty: 5, average: 90_000, price: 40_000 }],
      }),
    });

    const heldCand = bookHeld.candidates.find((c) => c.code === '005930')!;
    assert.ok(
      heldCand.votes.totalScore <= -2,
      `SignalBook 보유 종목 rule_exit(totalScore <= -2) 100% 보존 (actual=${heldCand.votes.totalScore})`,
    );

    const reboundCand = bookHeld.candidates.find((c) => c.code === '068270')!;
    assert.equal(reboundCand.votes.meanReversion, 1, '반등 후보 meanReversion=+1 유지');
    assert.equal(reboundCand.votes.squeeze, 0, '반등 후보 ttm_squeeze/bollinger_squeeze 미보유 sell 중립화(0)');
    assert.equal(reboundCand.votes.totalScore, 1, '반등 후보 totalScore 0→+1 상쇄 편향 해소');
    assert.ok(reboundCand.allocatedBudget > 0, 'totalScore=+1 복원 시 신규 진입 예산 정상 배정');

    // 4) PaperAutopilot 실제 rule_exit 트리거 보존 확인: 보유 포지션에 totalScore<=-2 SignalBook 저장 후 WS 틱 수신 → rule_exit 매도 주문 실행
    const tickNowMs = Date.parse('2026-12-03T09:30:00+09:00');
    const exitReasons: string[] = [];
    const kis = new KisClient(
      {
        key: 'PS_TEST_APP_KEY_1234567890',
        secret: 'PS_TEST_APP_SECRET_1234567890',
        account: '50123456',
        product: '01',
      },
      async () => Response.json({ rt_cd: '0', output: [], output1: [], output2: [] }),
      0,
    );
    kis.connection = () =>
      makeConnection({
        positions: [{ code: '005930', name: '삼성전자', qty: 5, average: 90_000, price: 40_000 }],
      });
    const account = kis.accountFingerprint();
    const paper = new PaperBroker(store, kis);
    const realtime = new Realtime(store, paper, undefined, undefined, () => tickNowMs);
    const market = new MarketData(store, kis, fetch, () => false);
    const sync = new MarketDataSync(store, kis, market, () => false);
    const autopilot = new PaperAutopilot({
      store,
      kis,
      paper,
      realtime,
      sync,
      dedicatedRun: false,
      now: () => tickNowMs,
    });
    try {
      store.saveAutopilotSignalBook(account, '2026-12-03', bookHeld.inputsHash, bookHeld, bookHeld.generatedAt);
      store.replaceAutopilotPositions(account, [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 5,
          sellableQty: 5,
          averagePrice: 86_200,
          currentPrice: 86_200,
          highestPrice: 86_200,
          atrValue: null,
          stopLossPrice: 82_000,
          chandelierStopPrice: null,
          effectiveStopPrice: 82_000,
          takeProfitPrice: 96_000,
          distanceToStopPct: 4.87,
          entryDay: '2026-12-01',
          carriedOver: true,
          managedByAutopilot: true,
          managedQty: 5,
          updatedAt: new Date(tickNowMs - 5_000).toISOString(),
        },
      ]);
      (realtime as unknown as { socketOwner: () => string }).socketOwner = () => 'autopilot';
      const internals = autopilot as unknown as {
        armed: boolean;
        wsMode: string;
        protectiveOnlyLatch: boolean;
        enqueueExitOrder: (pos: unknown, reason: string) => Promise<void>;
        handleWsTick: (tick: {
          code: string;
          price: number;
          volume: number;
          time: number;
          receivedAtMs: number;
          revision: number;
          reconciledRevision: number;
          stopped: boolean;
        }) => Promise<void>;
      };
      internals.armed = true;
      internals.wsMode = 'live_ws';
      internals.protectiveOnlyLatch = false;
      internals.enqueueExitOrder = async (_pos, reason) => {
        exitReasons.push(reason);
      };

      // 손절가(82,000) 위 & 익절가(96,000) 아래 중립 가격(86,200)에서 totalScore <= -2로 rule_exit 발동 검증
      await internals.handleWsTick({
        code: '005930',
        price: 86_200,
        volume: 100_000,
        time: tickNowMs,
        receivedAtMs: tickNowMs,
        revision: 1,
        reconciledRevision: 1,
        stopped: false,
      });
      assert.deepEqual(exitReasons, ['rule_exit'], '보유 종목 totalScore <= -2 시 rule_exit 정상 호출');
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

test(
  '#458-4. 스튜디오 단일 규칙(single) 6종 중립화(거짓 매도 chosenReason 미기록) vs 비대상 -1 유지 & portfolio 분기 불변',
  withTempStore(async (store) => {
    const code = '005930';
    const holding: Holding = { barsHeld: 3, entryPrice: 100 };
    const makePromoted = (id: string, rule: StrategyRule): PromotedStudioCandidateInput => {
      const genome: StrategyGenomeV1 = fromLegacyStrategy({
        code,
        rule,
        origin: `issue458_studio_${id}`,
      });
      return {
        candidateId: `studio-cand-${id}`,
        genomeId: genome.id,
        stage: 'paper_probation',
        eligible: true,
        armingEligible: true,
        artifactHash: 'a'.repeat(64),
        datasetSha: 'b'.repeat(64),
        genome,
      };
    };

    // 1) 6종 상태성 규칙: 미보유(!holding) 시 vote=0 + 거짓 매도 chosenReason(null) 미기록, 보유 시 vote=-1 + 매도 사유 기록, buy는 +1 불변
    const statefulKinds = [
      'bollinger_percent_b',
      'disparity_reversion',
      'adx_dmi_trend',
      'bollinger_squeeze',
      'ttm_squeeze',
      'low_volume_pullback',
    ] as const;

    for (const kind of statefulKinds) {
      const rule = STRATEGY_CATALOG[kind].presets.basic;
      const { buyBars, sellBars } = makeRuleSignalFixture(code, rule);
      const promoted = [makePromoted(kind, rule)];

      const flatSellRes = evaluateStudioBridgeForSymbol(code, new Map([[code, sellBars]]), undefined, promoted);
      assert.equal(flatSellRes.vote, 0, `스튜디오 ${kind} 미보유 sell → vote=0`);
      assert.equal(flatSellRes.reason, null, `스튜디오 ${kind} 미보유 중립화 시 거짓 매도 chosenReason 미기록`);

      const heldSellRes = evaluateStudioBridgeForSymbol(code, new Map([[code, sellBars]]), holding, promoted);
      assert.equal(heldSellRes.vote, -1, `스튜디오 ${kind} 보유 sell → vote=-1 보존`);
      assert.ok(
        heldSellRes.reason?.startsWith(`[스튜디오:${kind}]`),
        `스튜디오 ${kind} 보유 sell 사유 기록 확인 (actual=${heldSellRes.reason})`,
      );

      const flatBuyRes = evaluateStudioBridgeForSymbol(code, new Map([[code, buyBars]]), undefined, promoted);
      assert.equal(flatBuyRes.vote, 1, `스튜디오 ${kind} 미보유 buy → vote=+1 불변`);
      assert.ok(
        flatBuyRes.reason?.startsWith(`[스튜디오:${kind}]`),
        `스튜디오 ${kind} 미보유 buy 사유 기록 확인`,
      );
    }

    // 2) 비대상 3종(donchian_breakout, ma_crossover, macd_momentum): 미보유에서도 vote=-1 및 매도 사유 유지
    const nonTargetKinds = ['donchian_breakout', 'ma_crossover', 'macd_momentum'] as const;
    for (const kind of nonTargetKinds) {
      const rule = STRATEGY_CATALOG[kind].presets.basic;
      const { sellBars } = makeRuleSignalFixture(code, rule);
      const promoted = [makePromoted(kind, rule)];

      const flatSellRes = evaluateStudioBridgeForSymbol(code, new Map([[code, sellBars]]), undefined, promoted);
      assert.equal(flatSellRes.vote, -1, `스튜디오 비대상 ${kind} 미보유 sell → vote=-1 유지`);
      assert.ok(
        flatSellRes.reason?.startsWith(`[스튜디오:${kind}]`),
        `스튜디오 비대상 ${kind} 미보유 매도 사유 기록 유지`,
      );
    }

    // 3) 복수 스튜디오 후보 결합: 선행 buy(+1) 뒤에 중립화된 상태성 sell(0)이 와도 buy 사유·표가 오염되지 않고,
    //    중립화된 상태성 sell(0) 뒤에 비대상 sell(-1)이 오면 비대상 매도 사유가 정상 기록된다.
    const ttmRule = STRATEGY_CATALOG.ttm_squeeze.presets.basic;
    const donchianRule = STRATEGY_CATALOG.donchian_breakout.presets.basic;
    const dispRule = STRATEGY_CATALOG.disparity_reversion.presets.basic;
    // ttm_squeeze(warmup=22)와 donchian_breakout(warmup=21) 모두 충족하도록 25봉 시계열로 구성
    const sharedSellBars = attachKrxDates(code, '20261202', [
      ...Array.from({ length: 24 }, () => ({ open: 99, high: 101, low: 99, close: 100, volume: 100_000 })),
      { open: 79, high: 81, low: 79, close: 80, volume: 100_000 },
    ]);
    assert.equal(evaluateClose(sharedSellBars, ttmRule, undefined).signal, 'sell');
    assert.equal(evaluateClose(sharedSellBars, donchianRule, undefined).signal, 'sell');

    const neutralThenNonTarget = evaluateStudioBridgeForSymbol(
      code,
      new Map([[code, sharedSellBars]]),
      undefined,
      [makePromoted('ttm-first', ttmRule), makePromoted('donchian-second', donchianRule)],
    );
    assert.equal(neutralThenNonTarget.vote, -1);
    assert.ok(neutralThenNonTarget.reason?.startsWith('[스튜디오:donchian_breakout]'));

    // ttm(22봉)과 disp(20봉)가 동시에 평가되도록 25봉으로 구성 (#463 N-2: 미사용 dispBuyBars 제거)
    const comboBuyBars = attachKrxDates(code, '20261202', [
      ...Array.from({ length: 24 }, () => ({ open: 99, high: 101, low: 99, close: 100, volume: 100_000 })),
      { open: 79, high: 81, low: 79, close: 80, volume: 100_000 },
    ]);
    assert.equal(evaluateClose(comboBuyBars, dispRule, undefined).signal, 'buy');
    assert.equal(evaluateClose(comboBuyBars, ttmRule, undefined).signal, 'sell');

    const buyThenNeutral = evaluateStudioBridgeForSymbol(
      code,
      new Map([[code, comboBuyBars]]),
      undefined,
      [makePromoted('disp-buy', dispRule), makePromoted('ttm-neutral', ttmRule)],
    );
    assert.equal(buyThenNeutral.vote, 1, '선행 buy(+1) 뒤 중립화 sell(0)은 합계 +1 유지');
    assert.ok(
      buyThenNeutral.reason?.startsWith('[스튜디오:disparity_reversion]'),
      '중립화 후보가 선행 buy 사유를 덮어쓰지 않는다',
    );

    // 4) buildAutopilotSignalBook E2E: useStudioCandidates=true에서 중립화 시 cand.reasons에 [스튜디오:*] 거짓 매도 사유 미기록
    seedMasters(store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    const { sellBars: ttmSellBars } = makeRuleSignalFixture('005930', ttmRule);
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', ttmSellBars);

    const bookStudioFlat = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-issue458-studio-flat',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, useStudioCandidates: true },
      connection: makeConnection(),
      promotedStudioCandidates: [makePromoted('ttm-e2e', ttmRule)],
    });
    const studioFlatCand = bookStudioFlat.candidates.find((c) => c.code === '005930')!;
    assert.equal(studioFlatCand.votes.studio, 0, 'E2E 스튜디오 ttm_squeeze 미보유 vote=0');
    assert.equal(
      studioFlatCand.reasons.some((r) => r.startsWith('[스튜디오:')),
      false,
      'E2E 스튜디오 중립화 시 cand.reasons에 거짓 매도 사유 미기록',
    );

    const bookStudioHeld = await buildAutopilotSignalBook({
      store,
      kis: createFakeKis(),
      account: 'acc-issue458-studio-held',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, useStudioCandidates: true },
      connection: makeConnection({
        positions: [{ code: '005930', name: '삼성전자', qty: 3, average: 100, price: 80 }],
      }),
      promotedStudioCandidates: [makePromoted('ttm-e2e-held', ttmRule)],
    });
    const studioHeldCand = bookStudioHeld.candidates.find((c) => c.code === '005930')!;
    assert.equal(studioHeldCand.votes.studio, -1, 'E2E 스튜디오 ttm_squeeze 보유 vote=-1 보존');
    assert.equal(
      studioHeldCand.reasons.some((r) => r.startsWith('[스튜디오:ttm_squeeze]')),
      true,
      'E2E 스튜디오 보유 청산 매도 사유 기록 확인',
    );

    // 5) projection.kind === 'portfolio' 분기 불변 확인: 미보유 상태에서도 탈락 자산 weight=0 → vote=-1 유지
    const winnerBars = makeKrxTradingBars('005930', '20261202', 40, { mode: 'uptrend_breakout', basePrice: 60_000 });
    const loserBars = attachKrxDates(
      '000660',
      '20261202',
      Array.from({ length: 40 }, (_, i) => {
        const close = 100_000 - i * 1_000;
        return { open: close + 200, high: close + 300, low: close - 300, close, volume: 100_000 };
      }),
    );
    const portfolioGenome: StrategyGenomeV1 = fromLegacyStrategy({
      code: '005930',
      rule: {
        kind: 'dual_momentum',
        assets: ['005930', '000660'],
        safeAsset: null,
        lookbackDays: 20,
        rebalanceDays: 20,
      },
      origin: 'issue458_portfolio_unchanged',
    });
    const portfolioPromoted: PromotedStudioCandidateInput[] = [
      {
        candidateId: 'studio-port-1',
        genomeId: portfolioGenome.id,
        stage: 'paper_probation',
        eligible: true,
        armingEligible: true,
        artifactHash: 'c'.repeat(64),
        datasetSha: 'd'.repeat(64),
        genome: portfolioGenome,
      },
    ];
    const portfolioBarsMap = new Map<string, StoredBar[]>([
      ['005930', winnerBars],
      ['000660', loserBars],
    ]);
    const portfolioLoserRes = evaluateStudioBridgeForSymbol('000660', portfolioBarsMap, undefined, portfolioPromoted);
    assert.equal(portfolioLoserRes.vote, -1, 'portfolio 분기 미보유 탈락 자산 vote=-1 불변');
    assert.ok(portfolioLoserRes.reason?.startsWith('[스튜디오:dual_momentum]'), 'portfolio 분기 사유 기록 불변');
  }),
);
