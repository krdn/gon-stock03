import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  allocateSignalBookBudgets,
  buildAutopilotSignalBook,
  hasTrustedEtfBasket,
  reclampSignalBook,
  safeWeightedRoom,
  summarizeEtfWeightsFailure,
  summarizeUntrustedEtfBasket,
  type PromotedStudioCandidateInput,
  type SignalBookAllocationHolding,
} from '../server/autopilot/signal-book.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { KisClient, KisFailure } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime } from '../server/realtime.ts';
import { Store } from '../server/store.ts';
import { isKrxTradingDay, isoDay } from '../shared/krx-calendar.ts';
import { addDays, masterUrl, type StoredBar } from '../shared/market-data.ts';
import type { ConnectionState } from '../shared/model.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotSignalBookSchema,
  type PaperAutopilotCandidate,
  type PaperAutopilotPolicy,
} from '../shared/paper-autopilot.ts';
import { fromLegacyStrategy } from '../shared/quant/genome.ts';

function makeKrxTradingBars(
  code: string,
  endDateCompact: string,
  count = 60,
  basePrice = 60_000,
): StoredBar[] {
  const dates: string[] = [];
  let cursor = endDateCompact;
  for (let guard = 0; guard < count * 4 + 60 && dates.length < count; guard++) {
    if (isKrxTradingDay(isoDay(cursor))) {
      dates.push(cursor);
    }
    cursor = addDays(cursor, -1);
  }
  dates.reverse();

  return dates.map((date, idx) => {
    const isLast = idx === dates.length - 1;
    const raw = baseStartPrice(basePrice, idx, isLast);
    const close = Math.max(100, Math.round(raw / 100) * 100);
    const open = Math.max(100, close - 200);
    const high = isLast ? close + 100 : close + 200;
    const low = Math.max(50, open - 200);
    const volume = isLast ? 2_800_000 : 800_000 + (idx % 5) * 20_000;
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
      collectedAt: '2026-12-02T10:00:00.000Z',
    };
  });
}

function baseStartPrice(basePrice: number, idx: number, isLast: boolean): number {
  return basePrice + idx * 120 + (isLast ? 2_000 : 0);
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

function makeConnection(options?: {
  cash?: number;
  totalEquity?: number;
  positions?: NonNullable<ConnectionState['balance']>['positions'];
}): ConnectionState {
  const cash = options?.cash ?? 30_000_000;
  const totalEquity = options?.totalEquity ?? 30_000_000;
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
    const dir = mkdtempSync(join(tmpdir(), 'issue401-2-etf-worst-case-'));
    const store = new Store(join(dir, 'workspace.sqlite'));
    try {
      await fn(store, dir, t);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function createKisWithEtfFailureMode(
  mode: 'empty_output2' | 'truncated_100_sum',
): KisClient {
  return new KisClient(
    {
      key: 'PS_TEST_APP_KEY_1234567890',
      secret: 'PS_TEST_APP_SECRET_1234567890',
      account: '50123456',
      product: '01',
    },
    async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname.endsWith('/oauth2/tokenP')) {
        return Response.json({
          access_token: 'tok-401-2',
          expires_in: 86_400,
          access_token_token_expired: '2026-12-04 00:00:00',
        });
      }
      if (url.pathname.endsWith('/inquire-component-stock-price')) {
        if (mode === 'empty_output2') {
          return Response.json({ rt_cd: '0', output2: [] });
        }
        // KODEX 200 상위 100종목 절삭 시뮬레이션(합계 82.50% < 99.5%)
        return Response.json({
          rt_cd: '0',
          output2: [
            { stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '32.50' },
            { stck_shrn_iscd: '000660', etf_cnfg_issu_rlim: '25.00' },
            { stck_shrn_iscd: '035420', etf_cnfg_issu_rlim: '25.00' },
          ],
        });
      }
      return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
    },
    0,
  );
}

test(
  '401-2-1. 소액 확정 평가액 미확인 보유 ETF(069500 2주=166,500원) 존재 시 미확인 ETF만 veto하고 일반 주식은 (한도 - 기보유 - 166,500) 이내로 정상 배분하며 실패 사유를 가시화한다',
  withTempStore(async (store) => {
    const universe: Array<{ code: string; name: string; kind?: 'stock' | 'etf'; sector: string }> = [
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '122630', name: 'KODEX 레버리지', kind: 'etf', sector: '지수' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '042700', name: '한미반도체', sector: '반도체' },
      { code: '000990', name: 'DB하이텍', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
      { code: '035720', name: '카카오', sector: '인터넷' },
      { code: '005380', name: '현대차', sector: '자동차' },
      { code: '000270', name: '기아', sector: '자동차' },
    ];
    seedMasters(store, universe);
    for (const sym of universe) {
      store.saveMorningScanSymbol(
        sym.code,
        '20261202',
        'cal-v1',
        'passed',
        makeKrxTradingBars(sym.code, '20261202', 60, sym.kind === 'etf' ? 75_000 : 60_000),
      );
    }

    store.update((s) => {
      s.risk.maxPosition = 2_500_000;
      s.risk.maxOrder = 1_000_000;
    });
    const policy: PaperAutopilotPolicy = {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      maxPositionAmount: 2_500_000,
      maxOrderAmount: 1_000_000,
      maxPositions: 10,
      minCashReservePct: 15,
    };

    const studioGenome = fromLegacyStrategy({
      code: '005930',
      rule: {
        kind: 'donchian_breakout',
        entryLookback: 20,
        exitLookback: 10,
        volumeMultiplier: 1,
      },
      origin: 'issue401_2_studio',
    });
    const promoted: PromotedStudioCandidateInput[] = [
      {
        candidateId: 'studio-005930',
        genomeId: studioGenome.id,
        stage: 'paper_probation',
        eligible: true,
        artifactHash: 'c'.repeat(64),
        datasetSha: 'd'.repeat(64),
        genome: studioGenome,
      },
    ];

    for (const [mode, expectedReasonTag] of [
      ['empty_output2', 'empty_output2'],
      ['truncated_100_sum', 'weight_sum_out_of_range'],
    ] as const) {
      const kis = createKisWithEtfFailureMode(mode);
      const book = await buildAutopilotSignalBook({
        store,
        kis,
        account: 'acc-401-2',
        day: '2026-12-03',
        nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
        openTime: '09:00',
        policy,
        promotedStudioCandidates: promoted,
        connection: makeConnection({
          cash: 30_000_000,
          totalEquity: 30_166_500,
          positions: [
            {
              code: '069500',
              name: 'KODEX 200',
              qty: 2,
              average: 83_000,
              price: 83_250, // 2주 × 83,250원 = 166,500원 확정 평가액
            },
          ],
        }),
      });

      assert.equal(paperAutopilotSignalBookSchema.safeParse(book).success, true, mode);
      assert.equal(book.candidates.length, 10, mode);
      assert.equal(book.unvaluedHeldEtf, false, mode);
      assert.equal(book.studioCandidatesUsed, 1, mode);

      // ① 보유·비보유 미확인 ETF 자체 신규 매수는 여전히 100% veto + 예산 0원 유지
      for (const etfCode of ['069500', '122630']) {
        const etfCand = book.candidates.find((c) => c.code === etfCode)!;
        assert.equal(etfCand.vetoed, true, `${mode}:${etfCode} vetoed`);
        assert.ok(etfCand.vetoReasons.includes('ETF 구성비 미확인'), `${mode}:${etfCode} reason`);
        assert.equal(etfCand.exposureRoom, 0, `${mode}:${etfCode} exposureRoom`);
        assert.equal(etfCand.allocatedBudget, 0, `${mode}:${etfCode} allocatedBudget`);
      }
      // 보유 ETF(069500)는 보호매도 감시를 위해 WS 구독 슬롯에 최우선 포함됨
      assert.equal(book.subscribedCodes.includes('069500'), true, mode);

      // ② 일반 주식 8종목은 전면 veto 없이 정상 평가되며 최악 상한(2,500,000 - 166,500 = 2,333,500) 이내로 배분됨
      const stockCandidates = book.candidates.filter((c) => c.kind === 'stock');
      assert.equal(stockCandidates.length, 8, mode);
      for (const cand of stockCandidates) {
        assert.equal(cand.vetoed, false, `${mode}:${cand.code} should not be globally vetoed`);
        assert.equal(
          cand.vetoReasons.includes('보유 ETF 기초 노출도 미확정'),
          false,
          `${mode}:${cand.code}`,
        );
        assert.ok(cand.exposureRoom <= 2_500_000 - 166_500, `${mode}:${cand.code} room bound`);
      }

      // ③ 반도체 4종목 경쟁 시: 1순위(005930, 스튜디오 가산 총점 1위) 1,000,000 + 2순위(000660) 1,000,000 + 3순위(000990) 333,500 + 4순위(042700) 0 = 정확히 2,333,500원!
      const semiAllocated = stockCandidates
        .filter((c) => c.sector === '반도체')
        .map((c) => ({ code: c.code, room: c.exposureRoom, budget: c.allocatedBudget }));
      assert.deepEqual(
        semiAllocated,
        [
          { code: '005930', room: 2_333_500, budget: 1_000_000 },
          { code: '000660', room: 1_333_500, budget: 1_000_000 },
          { code: '000990', room: 333_500, budget: 333_500 },
          { code: '042700', room: 0, budget: 0 },
        ],
        mode,
      );

      // 모든 섹터·종목에서 `기보유 노출(0) + 신규 배정 합 + V_unknown_etf(166,500) <= 2,500,000` 엄격 성립 확인
      const newBySector = new Map<string, number>();
      for (const cand of book.candidates) {
        assert.ok(cand.allocatedBudget + 166_500 <= 2_500_000, `${mode}:${cand.code} pos invariant`);
        if (cand.sector) {
          newBySector.set(cand.sector, (newBySector.get(cand.sector) ?? 0) + cand.allocatedBudget);
        }
      }
      assert.equal(newBySector.get('반도체')! + 166_500, 2_500_000, mode);
      assert.equal(newBySector.get('인터넷')! + 166_500, 2_166_500, mode);
      assert.equal(newBySector.get('자동차')! + 166_500, 2_166_500, mode);
      for (const [sec, allocatedSum] of newBySector) {
        assert.ok(allocatedSum + 166_500 <= 2_500_000, `${mode}:sector ${sec}`);
      }

      // ④ SignalBook.warnings에 실패 사유 코드와 166,500원 최악 상한 보수 차감 안내가 모두 투명하게 기록됨
      assert.ok(
        book.warnings.some(
          (w) =>
            w.includes('069500') &&
            w.includes(expectedReasonTag) &&
            w.includes('166,500원') &&
            w.includes('최악 상한'),
        ),
        `${mode}: warnings=${JSON.stringify(book.warnings)}`,
      );
      assert.ok(
        book.warnings.some((w) => w.includes('122630') && w.includes(expectedReasonTag)),
        `${mode}: non-held ETF warning`,
      );
    }
  }),
);

test(
  '401-2-2. 대액 확정 평가액 미확인 보유 ETF(V_unknown_etf >= 한도) 및 기보유+V_unknown_etf 한도 도달 시 Fail-Closed veto 및 예산 0원 차단',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '122630', name: 'KODEX 레버리지', kind: 'etf', sector: '지수' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
    ]);
    for (const code of ['069500', '122630', '005930', '000660', '035420']) {
      store.saveMorningScanSymbol(code, '20261202', 'cal-v1', 'passed', makeKrxTradingBars(code, '20261202'));
    }
    store.update((s) => {
      s.risk.maxPosition = 2_500_000;
      s.risk.maxOrder = 1_000_000;
    });
    const policy: PaperAutopilotPolicy = {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      maxPositionAmount: 2_500_000,
      maxOrderAmount: 1_000_000,
      maxPositions: 5,
    };
    const kis = createKisWithEtfFailureMode('empty_output2');

    // (1) 단일 미확인 보유 ETF 평가액(2,500,000원) >= 한도(2,500,000원) → 전 후보 최악 상한 도달 veto & 0원
    const saturatedBook = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-sat',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy,
      connection: makeConnection({
        positions: [{ code: '069500', name: 'KODEX 200', qty: 50, average: 50_000, price: 50_000 }],
      }),
    });
    assert.equal(saturatedBook.candidates.length, 5);
    for (const cand of saturatedBook.candidates) {
      assert.equal(cand.vetoed, true, `saturated:${cand.code}`);
      assert.ok(
        cand.vetoReasons.includes('보유 ETF 최악 가정 노출 한도 도달'),
        `saturated reason:${cand.code} -> ${JSON.stringify(cand.vetoReasons)}`,
      );
      assert.equal(cand.exposureRoom, 0);
      assert.equal(cand.allocatedBudget, 0);
    }

    // (2) 복수 소액 미확인 보유 ETF 합산(1,300,000 + 1,250,000 = 2,550,000원 > 2,500,000원) → 전 후보 veto & 0원
    const multiEtfSaturatedBook = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-multi-sat',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy,
      connection: makeConnection({
        positions: [
          { code: '069500', name: 'KODEX 200', qty: 26, average: 50_000, price: 50_000 },
          { code: '122630', name: 'KODEX 레버리지', qty: 25, average: 50_000, price: 50_000 },
        ],
      }),
    });
    for (const cand of multiEtfSaturatedBook.candidates) {
      assert.equal(cand.vetoed, true);
      assert.ok(cand.vetoReasons.includes('보유 ETF 최악 가정 노출 한도 도달'));
      assert.equal(cand.exposureRoom, 0);
      assert.equal(cand.allocatedBudget, 0);
    }

    // (3) 기보유 반도체(005930: 2,400,000원) + 미확인 보유 ETF(069500: 166,500원) → 반도체 후보만 한도 도달 veto, 인터넷은 정상 배정
    const sectorSelectiveBook = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-selective',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy,
      connection: makeConnection({
        positions: [
          { code: '005930', name: '삼성전자', qty: 30, average: 80_000, price: 80_000 }, // 2,400,000원
          { code: '069500', name: 'KODEX 200', qty: 2, average: 83_000, price: 83_250 }, // 166,500원
        ],
      }),
    });
    for (const semiCode of ['005930', '000660']) {
      const semiCand = sectorSelectiveBook.candidates.find((c) => c.code === semiCode)!;
      assert.equal(semiCand.vetoed, true, semiCode);
      assert.ok(semiCand.vetoReasons.includes('보유 ETF 최악 가정 노출 한도 도달'), semiCode);
      assert.equal(semiCand.exposureRoom, 0, semiCode);
      assert.equal(semiCand.allocatedBudget, 0, semiCode);
    }
    const naverCand = sectorSelectiveBook.candidates.find((c) => c.code === '035420')!;
    assert.equal(naverCand.vetoed, false);
    assert.equal(naverCand.exposureRoom, 2_500_000 - 166_500);
    assert.equal(naverCand.allocatedBudget, 1_000_000);
  }),
);

test(
  '401-2-3. 가격/평가액 자체가 미확정(unvalued / 비유한 / <= 0)인 보유 ETF·종목 존재 시 기존 전역 Fail-Closed veto 및 예산 0원 차단을 100% 유지한다',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
    ]);
    // 069500은 확정 일봉도 부재로 두어 prevClose 폴백도 없는 순수 미평가 상태 구성
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202'));
    store.saveMorningScanSymbol('035420', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('035420', '20261202'));

    const kis = createKisWithEtfFailureMode('empty_output2');
    const unvaluedEtfBook = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-unvalued-etf',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection({
        positions: [{ code: '069500', name: 'KODEX 200', qty: 2, average: 0, price: null }],
      }),
    });

    assert.equal(unvaluedEtfBook.unvaluedHeldEtf, true);
    for (const cand of unvaluedEtfBook.candidates) {
      assert.equal(cand.vetoed, true, `unvalued ETF must globally veto ${cand.code}`);
      assert.ok(cand.vetoReasons.includes('보유 ETF 기초 노출도 미확정'), cand.code);
      assert.equal(cand.exposureRoom, 0, cand.code);
      assert.equal(cand.allocatedBudget, 0, cand.code);
    }

    // 보유 일반 주식(000660)이 평가액 미확정인 경우에도 포트폴리오 전역 Fail-Closed veto('보유 자산 평가액 미확정') 유지
    seedMasters(store, [
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
    ]);
    const unvaluedStockBook = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-unvalued-stock',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection({
        positions: [{ code: '000660', name: 'SK하이닉스', qty: 5, average: 0, price: null }],
      }),
    });
    for (const cand of unvaluedStockBook.candidates) {
      assert.equal(cand.vetoed, true, `unvalued stock must globally veto ${cand.code}`);
      assert.ok(cand.vetoReasons.includes('보유 자산 평가액 미확정'), cand.code);
      assert.equal(cand.exposureRoom, 0, cand.code);
      assert.equal(cand.allocatedBudget, 0, cand.code);
    }

    // allocateSignalBookBudgets 직접 호출 시 비정상 평가액 보유 케이스 전수 0원 차단 검증
    const stubCandidate: PaperAutopilotCandidate = {
      ...unvaluedEtfBook.candidates.find((c) => c.code === '035420')!,
      vetoed: false,
      vetoReasons: [],
      allocatedBudget: 1_000_000,
      originalAllocatedBudget: 1_000_000,
      exposureRoom: 2_500_000,
    };
    const malformedHoldings: Array<[string, SignalBookAllocationHolding]> = [
      ['unvalued=true ETF', { code: '069500', value: 166_500, kind: 'etf', unvalued: true }],
      ['value=0 ETF', { code: '069500', value: 0, kind: 'etf' }],
      ['value=-100 ETF', { code: '069500', value: -100, kind: 'etf' }],
      ['value=NaN ETF', { code: '069500', value: Number.NaN, kind: 'etf' }],
      ['value=Infinity ETF', { code: '069500', value: Number.POSITIVE_INFINITY, kind: 'etf' }],
      ['value=-1 stock', { code: '005930', value: -1, kind: 'stock' }],
      ['value=NaN stock', { code: '005930', value: Number.NaN, kind: 'stock' }],
    ];
    for (const [label, badHolding] of malformedHoldings) {
      const res = allocateSignalBookBudgets({
        candidates: [stubCandidate],
        policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
        risk: { maxOrder: 1_000_000, maxPosition: 2_500_000 },
        cautiousMacro: false,
        holdings: [badHolding],
        etfBaskets: {},
        unvaluedHeldEtf: false,
        resolveSector: () => '인터넷',
        totalEquity: 20_000_000,
        availableCash: 20_000_000,
      });
      assert.deepEqual(res, [{ exposureRoom: 0, allocatedBudget: 0 }], label);
    }
  }),
);

test('401-2-4. 섹터 미상(미분류) 보유·후보 중첩 포함 모든 실제 섹터·바스켓 배정 하에서 한도 초과 확률 0% 수학적 불변식 검증', () => {
  const makeStub = (
    code: string,
    kind: 'stock' | 'etf',
    sector?: string,
  ): PaperAutopilotCandidate => ({
    code,
    name: `종목${code}`,
    kind,
    ...(sector ? { sector } : {}),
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
    votes: { trend: 1, squeeze: 1, meanReversion: 1, breakout: 1, studio: 0, totalScore: 4 },
    studioEvidence: null,
    vetoed: false,
    vetoReasons: [],
    allocatedBudget: 0,
    exposureRoom: 0,
    subscribed: true,
    sources: ['watchlist'],
    reasons: [],
  });

  const maxPosition = 2_500_000;
  const maxOrder = 1_000_000;
  const candidates: PaperAutopilotCandidate[] = [
    makeStub('069500', 'etf', '지수'), // 미확인 ETF 후보 (vetoed=false로 전달해도 allocate 단계에서 0 차단 검증!)
    makeStub('091160', 'etf', '지수'), // 확인된 ETF 후보 (005930 50% + 900001[미분류] 50%)
    makeStub('005930', 'stock', '반도체'),
    makeStub('000660', 'stock', '반도체'),
    makeStub('900001', 'stock', undefined), // 섹터 미상 1
    makeStub('900002', 'stock', undefined), // 섹터 미상 2
    makeStub('035420', 'stock', '인터넷'),
  ];
  const etfBaskets = {
    '091160': { '005930': 0.5, '900001': 0.5 },
  };
  const knownSectors: Record<string, string | undefined> = {
    '005930': '반도체',
    '000660': '반도체',
    '035420': '인터넷',
    '900001': undefined,
    '900002': undefined,
    '900003': undefined,
  };
  const holdings: SignalBookAllocationHolding[] = [
    { code: '069500', value: 166_500, kind: 'etf' }, // 미확인 보유 ETF 1
    { code: '122630', value: 133_500, kind: 'etf' }, // 미확인 보유 ETF 2 (합산 V_unknown_etf = 300,000원)
    { code: '005930', value: 700_000, kind: 'stock' }, // 반도체 기보유 700,000원
    { code: '900003', value: 200_000, kind: 'stock' }, // 섹터 미상 기보유 200,000원
  ];

  const allocations = allocateSignalBookBudgets({
    candidates,
    policy: {
      maxOrderAmount: maxOrder,
      maxPositionAmount: maxPosition,
      maxPositions: 10,
      minCashReservePct: 15,
    },
    risk: { maxOrder, maxPosition },
    cautiousMacro: false,
    holdings,
    etfBaskets,
    unvaluedHeldEtf: false,
    resolveSector: (code) => knownSectors[code],
    totalEquity: 50_000_000,
    availableCash: 50_000_000,
  });

  // 미확인 ETF 후보는 vetoed=false 입력에도 방어 심화로 0원 차단됨
  assert.deepEqual(allocations[0], { exposureRoom: 0, allocatedBudget: 0 });
  // 확인된 ETF 및 일반 주식은 양수 예산을 배정받음
  assert.ok(allocations[1].allocatedBudget > 0);
  assert.ok(allocations[6].allocatedBudget > 0);

  // 적대적 실제 세계 배정(Adversarial Ground-Truth Check):
  // 미분류 종목(900001, 900002, 900003)의 실제 섹터를 {'반도체', '인터넷', '제3섹터'}의 모든 조합(3^3=27가지)으로 두고,
  // 미확인 보유 ETF(합산 300,000원)가 임의의 단일 종목·섹터에 100% 집중된 모든 경우를 전수 대입해도 한도(2,500,000원) 초과 0건!
  const possibleRealSectors = ['반도체', '인터넷', '기타단일섹터'] as const;
  const allCodes = ['005930', '000660', '035420', '900001', '900002', '900003'] as const;

  for (const s1 of possibleRealSectors) {
    for (const s2 of possibleRealSectors) {
      for (const s3 of possibleRealSectors) {
        const groundTruthSector: Record<string, string> = {
          '005930': '반도체',
          '000660': '반도체',
          '035420': '인터넷',
          '900001': s1,
          '900002': s2,
          '900003': s3,
        };
        for (const concentratedCode of allCodes) {
          const trueConstituent = new Map<string, number>();
          const trueSector = new Map<string, number>();
          const addExp = (code: string, amount: number) => {
            trueConstituent.set(code, (trueConstituent.get(code) ?? 0) + amount);
            const sec = groundTruthSector[code];
            trueSector.set(sec, (trueSector.get(sec) ?? 0) + amount);
          };

          // 기보유 확정 종목 + 미확인 ETF 100% 집중 최악 대입
          addExp('005930', 700_000);
          addExp('900003', 200_000);
          addExp(concentratedCode, 166_500 + 133_500);

          // 신규 배정분 반영
          candidates.forEach((cand, idx) => {
            const b = allocations[idx].allocatedBudget;
            if (b <= 0) return;
            if (cand.code === '091160') {
              addExp('005930', b * 0.5);
              addExp('900001', b * 0.5);
            } else {
              addExp(cand.code, b);
            }
          });

          for (const [c, amt] of trueConstituent) {
            assert.ok(
              amt <= maxPosition,
              `종목 한도 초과: ${c} ${amt} > ${maxPosition} (집중=${concentratedCode})`,
            );
          }
          for (const [sec, amt] of trueSector) {
            assert.ok(
              amt <= maxPosition,
              `섹터 한도 초과: ${sec} ${amt} > ${maxPosition} (900001=${s1},900002=${s2},900003=${s3},집중=${concentratedCode})`,
            );
          }
        }
      }
    }
  }
});

test(
  '401-2-5. PaperAutopilot 서비스 통합: arm()·updatePolicy()·onRiskUpdated() 전 경로에서 소액 미확인 보유 ETF 최악 상한 차감이 일관 유지된다',
  withTempStore(async (store) => {
    const nowMs = Date.parse('2026-12-03T08:40:00+09:00');
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
    ]);
    for (const code of ['069500', '005930', '035420']) {
      store.saveMorningScanSymbol(code, '20261202', 'cal-v1', 'passed', makeKrxTradingBars(code, '20261202'));
    }

    const kis = new KisClient(
      {
        key: 'PS_TEST_APP_KEY_1234567890',
        secret: 'PS_TEST_APP_SECRET_1234567890',
        account: '50123456',
        product: '01',
      },
      async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname.endsWith('/oauth2/tokenP')) {
          return Response.json({
            access_token: 'tok-401-2-svc',
            expires_in: 86_400,
            access_token_token_expired: '2026-12-04 00:00:00',
          });
        }
        if (url.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [
              {
                pdno: '069500',
                prdt_name: 'KODEX 200',
                hldg_qty: '2',
                ord_psbl_qty: '2',
                pchs_avg_pric: '83250',
                prpr: '83250',
              },
            ],
            output2: [
              {
                dnca_tot_amt: '20000000',
                tot_evlu_amt: '20166500',
                prvs_rcdl_excc_amt: '20000000',
              },
            ],
          });
        }
        if (url.pathname.endsWith('/inquire-daily-ccld')) {
          return Response.json({ rt_cd: '0', output1: [] });
        }
        if (url.pathname.endsWith('/inquire-component-stock-price')) {
          return Response.json({ rt_cd: '0', output2: [] });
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
      const armed = await autopilot.arm({ adoptExistingHoldings: ['069500'] });
      const armedBook = armed.signalBook!;
      assert.equal(armedBook.unvaluedHeldEtf, false);

      const armedEtf = armedBook.candidates.find((c) => c.code === '069500')!;
      const armedSamsung = armedBook.candidates.find((c) => c.code === '005930')!;
      assert.equal(armedEtf.vetoed, true);
      assert.equal(armedEtf.allocatedBudget, 0);
      assert.equal(armedSamsung.vetoed, false);
      assert.equal(armedSamsung.exposureRoom, 2_500_000 - 166_500);
      assert.equal(armedSamsung.allocatedBudget, 1_000_000);

      // 정책 포지션 한도를 160,000원(<= 166,500원)으로 축소 시 즉시 0원으로 하향 클램프
      const tightened = autopilot.updatePolicy({
        expectedRevision: armed.revision,
        policy: { maxPositionAmount: 160_000, maxOrderAmount: 160_000 },
      });
      for (const c of tightened.signalBook!.candidates) {
        assert.equal(c.exposureRoom, 0, `tightened:${c.code}`);
        assert.equal(c.allocatedBudget, 0, `tightened:${c.code}`);
      }

      // 정책 포지션 한도를 다시 2,500,000원으로 복구 시 (2,500,000 - 166,500 = 2,333,500) 및 예산 1,000,000원 복원
      const restored = autopilot.updatePolicy({
        expectedRevision: tightened.revision,
        policy: { maxPositionAmount: 2_500_000, maxOrderAmount: 1_000_000 },
      });
      const restoredSamsung = restored.signalBook!.candidates.find((c) => c.code === '005930')!;
      assert.equal(restoredSamsung.exposureRoom, 2_333_500);
      assert.equal(restoredSamsung.allocatedBudget, 1_000_000);

      // 전역 위험 한도(state.risk.maxPosition)를 500,000원으로 축소 시 (500,000 - 166,500 = 333,500원) 반영
      store.update((s) => {
        s.risk.maxPosition = 500_000;
      });
      autopilot.onRiskUpdated();
      const riskClampedSamsung = autopilot
        .snapshot()
        .signalBook!.candidates.find((c) => c.code === '005930')!;
      assert.equal(riskClampedSamsung.exposureRoom, 333_500);
      assert.equal(riskClampedSamsung.allocatedBudget, 333_500);
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  }),
);

test(
  '401-2-6. summarizeEtfWeightsFailure 및 warnings 보안 검증: 시크릿·계좌번호·URL·원시 JSON 응답 본문 노출 0건',
  withTempStore(async (store) => {
    const prevEnvSecret = process.env.KIS_APP_SECRET;
    process.env.KIS_APP_SECRET = 'ENV_CANARY_APP_SECRET_987654321';
    try {
      assert.match(
        summarizeUntrustedEtfBasket(new Map()),
        /^empty_basket\(/,
      );
      assert.match(
        summarizeUntrustedEtfBasket(new Map([['005930', 1.5]])),
        /^invalid_component_weight\(/,
      );
      assert.match(
        summarizeUntrustedEtfBasket(new Map([['005930', 0.8125]])),
        /^weight_sum_out_of_range\(.*81\.25%/,
      );

      const kisErr = new KisFailure(
        'KIS upstream raw message with ENV_CANARY_APP_SECRET_987654321 and {"output2":[{"raw":"LEAK"}]}',
        'rejected',
        { code: 'ETF_UNAVAILABLE', httpStatus: 400 },
      );
      const kisSummary = summarizeEtfWeightsFailure(kisErr);
      assert.equal(kisSummary, 'kis_api_error(kind=rejected, code=ETF_UNAVAILABLE, http=400)');

      const kisErrSecretInCode = new KisFailure('secret in code', 'rejected', {
        code: 'ENV_CANARY_APP_SECRET_987654321',
        httpStatus: 500,
      });
      const kisSecretCodeSummary = summarizeEtfWeightsFailure(kisErrSecretInCode);
      assert.equal(kisSecretCodeSummary.includes('ENV_CANARY_APP_SECRET_987654321'), false);

      const leakyError = new Error(
        'Upstream fail Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.SUPER_SECRET_PAYLOAD ' +
          'appsecret=INLINE_APP_SECRET_123456 cano=50123456 ENV_CANARY_APP_SECRET_987654321 ' +
          'UNPREFIXED_RAW_HIGH_ENTROPY_TOKEN_ABCDEF0123456789 ' +
          'https://openapivts.koreainvestment.com:29443/uapi?appkey=QUERY_KEY_SECRET ' +
          '{"rt_cd":"1","msg1":"RAW_BODY_CANARY","output2":[{"stck_shrn_iscd":"005930"}]}',
      );
      const summary = summarizeEtfWeightsFailure(leakyError);

      seedMasters(store, [
        { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
        { code: '005930', name: '삼성전자', sector: '반도체' },
      ]);
      store.saveMorningScanSymbol('069500', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('069500', '20261202'));
      store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('005930', '20261202'));

      const leakyKis = {
        etfWeights: async () => {
          throw leakyError;
        },
      } as unknown as KisClient;

      const book = await buildAutopilotSignalBook({
        store,
        kis: leakyKis,
        account: 'acc-sec',
        day: '2026-12-03',
        nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
        openTime: '09:00',
        policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
        connection: makeConnection({
          positions: [{ code: '069500', name: 'KODEX 200', qty: 2, average: 83_250, price: 83_250 }],
        }),
      });

      const combinedOutput = `${summary}\n${book.warnings.join('\n')}`;
      for (const forbidden of [
        'SUPER_SECRET_PAYLOAD',
        'eyJhbGciOiJIUzI1NiJ9',
        'INLINE_APP_SECRET_123456',
        '50123456',
        'ENV_CANARY_APP_SECRET_987654321',
        'UNPREFIXED_RAW_HIGH_ENTROPY_TOKEN_ABCDEF0123456789',
        'QUERY_KEY_SECRET',
        'openapivts.koreainvestment.com',
        'RAW_BODY_CANARY',
        'stck_shrn_iscd',
      ]) {
        assert.equal(
          combinedOutput.includes(forbidden),
          false,
          `민감정보·원시 본문 유출 감지(${forbidden}): ${combinedOutput}`,
        );
      }
    } finally {
      if (prevEnvSecret === undefined) {
        delete process.env.KIS_APP_SECRET;
      } else {
        process.env.KIS_APP_SECRET = prevEnvSecret;
      }
    }
  }),
);

test(
  '401-2-R2-1. [Major 1] safeWeightedRoom 및 ETF 바스켓 초소형 양수 비중(1.9e-12, 1e-305) 입력 시 무한 루프 없이 즉시 유한 정수를 반환하고 한도 불변식을 보존한다',
  withTempStore(async (store) => {
    const startMs = Date.now();
    // 1) maxRoom 지정 및 미지정 모두에서 1.9e-12, 1e-305 초소형 비중이 즉시 종료됨을 검증
    for (const tinyWeight of [1.9e-12, 1e-305, Number.MIN_VALUE]) {
      const capped = safeWeightedRoom(2_333_500, tinyWeight, 2_500_000);
      assert.equal(capped, 2_500_000, `maxRoom capped for weight=${tinyWeight}`);
      assert.equal(Number.isSafeInteger(capped), true);

      const uncapped = safeWeightedRoom(2_333_500, tinyWeight);
      assert.equal(uncapped, Number.MAX_SAFE_INTEGER, `MAX_SAFE_INTEGER capped for weight=${tinyWeight}`);
      assert.equal(Number.isSafeInteger(uncapped), true);
    }

    // 2) hasTrustedEtfBasket을 실제로 통과하는 초소형 비중 포함 ETF 바스켓(1.0 + 1.9e-12, 1.0 + 1e-305) 종단간 검증
    seedMasters(store, [
      { code: '091160', name: 'KODEX 반도체', kind: 'etf', sector: '지수' },
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    for (const code of ['091160', '069500', '005930', '000660']) {
      store.saveMorningScanSymbol(code, '20261202', 'cal-v1', 'passed', makeKrxTradingBars(code, '20261202'));
    }

    for (const tinyWeight of [1.9e-12, 1e-305]) {
      const tinyBasket = new Map<string, number>([
        ['005930', 1],
        ['000660', tinyWeight],
      ]);
      assert.equal(hasTrustedEtfBasket(new Map([['091160', tinyBasket]]), '091160'), true);

      const fakeKis = {
        etfWeights: async (code: string) => {
          if (code === '091160') return tinyBasket;
          throw new Error('ETF 구성비 미확인');
        },
      } as unknown as KisClient;

      const book = await buildAutopilotSignalBook({
        store,
        kis: fakeKis,
        account: 'acc-tiny-weight',
        day: '2026-12-03',
        nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
        openTime: '09:00',
        policy: {
          ...DEFAULT_PAPER_AUTOPILOT_POLICY,
          maxPositionAmount: 2_500_000,
          maxOrderAmount: 1_000_000,
        },
        connection: makeConnection({
          positions: [{ code: '069500', name: 'KODEX 200', qty: 2, average: 83_250, price: 83_250 }],
        }),
      });

      assert.equal(paperAutopilotSignalBookSchema.safeParse(book).success, true);
      const etf091160 = book.candidates.find((c) => c.code === '091160')!;
      assert.equal(etf091160.vetoed, false);
      assert.ok(etf091160.exposureRoom <= 2_500_000 - 166_500);
      assert.ok(etf091160.allocatedBudget * (1 + tinyWeight) + 166_500 <= 2_500_000);
    }

    assert.ok(Date.now() - startMs < 2_000, '초소형 비중 처리가 지연 없이 즉시 완료되어야 한다');
  }),
);

test('401-2-R2-2. [Major 2 · Nit 1] 256자 초과 미종결 JSON·배열 조각, == 패딩·/ 접두 24자 Base64 토큰, [REDACTED] 경계 절단, Zod rt_cd 우선순위를 검증한다', () => {
  const prevEnvSecret = process.env.KIS_APP_SECRET;
  process.env.KIS_APP_SECRET = 'ENV_CANARY_APP_SECRET_987654321';
  try {
    // 1) Nit 1: null/원시 원소가 섞인 issues 배열에서도 예외 없이 동작하고 rt_cd 오류를 output2 누락보다 우선 분류
    assert.equal(
      summarizeEtfWeightsFailure({
        issues: [
          null,
          'malformed-issue',
          { path: ['output2'], code: 'invalid_type' },
          { path: ['rt_cd'], code: 'invalid_literal' },
        ],
      }),
      'rt_cd_nonzero(응답 결과 코드 비정상)',
    );

    // 2) Major 2a: 256자 초과 거대/미종결 JSON 객체 및 배열(환경변수 시크릿 포함 미종결 배열 포함) 원시 본문 비노출
    const longUnclosedJson = new Error(
      `Upstream parse failure: {"rt_cd":"1","msg1":"UNCLOSED_JSON_LEAK_CANARY","detail":"${'x'.repeat(420)}`,
    );
    const longClosedJson = new Error(
      `Upstream body error: {"rt_cd":"1","msg1":"LONG_CLOSED_JSON_CANARY","pad":"${'z'.repeat(420)}"}`,
    );
    const longUnclosedArray = new Error(
      `Upstream rows error: [{"stck_shrn_iscd":"005930","secret":"UNCLOSED_ARRAY_CANARY","pad":"${'y'.repeat(420)}`,
    );
    const envInsideUnclosedArray = new Error(
      'Upstream array leak: ["ENV_CANARY_APP_SECRET_987654321", "TAIL_AFTER_REDACTED_CANARY"',
    );

    for (const [label, err, canary] of [
      ['longUnclosedJson', longUnclosedJson, 'UNCLOSED_JSON_LEAK_CANARY'],
      ['longClosedJson', longClosedJson, 'LONG_CLOSED_JSON_CANARY'],
      ['longUnclosedArray', longUnclosedArray, 'UNCLOSED_ARRAY_CANARY'],
      ['envInsideUnclosedArray-1', envInsideUnclosedArray, 'ENV_CANARY_APP_SECRET_987654321'],
      ['envInsideUnclosedArray-2', envInsideUnclosedArray, 'TAIL_AFTER_REDACTED_CANARY'],
    ] as const) {
      const out = summarizeEtfWeightsFailure(err);
      assert.equal(out.includes(canary), false, `${label} leaked ${canary}: ${out}`);
      assert.equal(out.includes('stck_shrn_iscd'), false, `${label} leaked field: ${out}`);
    }

    // 3) Major 2b: \b 비단어 경계를 우회하던 == 패딩 및 /, + 시작 24자 이상 Base64 토큰 마스킹
    const base64BoundaryErr = new Error(
      'Auth token1 AbCdEfGhIjKlMnOpQrStUv== token2 /AbCdEfGhIjKlMnOpQrStUvW= token3 +1234567890abcdefghijkl==',
    );
    const base64Summary = summarizeEtfWeightsFailure(base64BoundaryErr);
    for (const token of [
      'AbCdEfGhIjKlMnOpQrStUv==',
      'AbCdEfGhIjKlMnOpQrStUv',
      '/AbCdEfGhIjKlMnOpQrStUvW=',
      'AbCdEfGhIjKlMnOpQrStUvW',
      '+1234567890abcdefghijkl==',
      '1234567890abcdefghijkl',
    ]) {
      assert.equal(base64Summary.includes(token), false, `Base64 token leaked(${token}): ${base64Summary}`);
    }

    // 4) Major 2c: 80자 절단 경계에 [REDACTED]가 걸릴 때 [REDACTE 등 중도 절단 발생 0건
    for (let prefixLen = 60; prefixLen <= 82; prefixLen++) {
      const boundaryErr = new Error(
        `${'P'.repeat(prefixLen)} AbCdEfGhIjKlMnOpQrStUv== trailing_context`,
      );
      const boundarySummary = summarizeEtfWeightsFailure(boundaryErr);
      assert.equal(
        boundarySummary.includes('AbCdEfGhIjKlMnOpQrStUv'),
        false,
        `prefixLen=${prefixLen}: ${boundarySummary}`,
      );
      assert.equal(
        /\[REDACTE(?!D\])/.test(boundarySummary),
        false,
        `[REDACTED] 중도 절단 감지(prefixLen=${prefixLen}): ${boundarySummary}`,
      );
    }
  } finally {
    if (prevEnvSecret === undefined) {
      delete process.env.KIS_APP_SECRET;
    } else {
      process.env.KIS_APP_SECRET = prevEnvSecret;
    }
  }
});

test(
  '401-2-R2-3. [Minor 1 · Minor 2] 정상 평가 ETF와 미평가 ETF·미평가 주식 혼재 시 미평가 대상만 정확히 분리 경고하고 전역 차단 문구를 정합화한다',
  withTempStore(async (store) => {
    seedMasters(store, [
      { code: '069500', name: 'KODEX 200', kind: 'etf', sector: '지수' },
      { code: '122630', name: 'KODEX 레버리지', kind: 'etf', sector: '지수' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
      { code: '035420', name: 'NAVER', sector: '인터넷' },
    ]);
    // 122630, 000660은 확정 일봉 미적재 + price=null, average=0 → 미평가(unvalued)
    // 069500은 price=83,250 확정 평가액 보유 ETF
    store.saveMorningScanSymbol('069500', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('069500', '20261202'));
    store.saveMorningScanSymbol('035420', '20261202', 'cal-v1', 'passed', makeKrxTradingBars('035420', '20261202'));

    const kis = createKisWithEtfFailureMode('empty_output2');

    // (1) 정상 평가 보유 ETF(069500) + 미평가 보유 ETF(122630)만 보유(미평가 주식 없음)
    const etfOnlyMixedBook = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-r2-minor-1',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection({
        positions: [
          { code: '069500', name: 'KODEX 200', qty: 2, average: 83_250, price: 83_250 },
          { code: '122630', name: 'KODEX 레버리지', qty: 3, average: 0, price: null },
        ],
      }),
    });
    const etfUnvaluedWarn = etfOnlyMixedBook.warnings.find((w) =>
      w.includes('평가단가를 확정할 수 없어'),
    )!;
    assert.ok(etfUnvaluedWarn, `ETF 미평가 경고 존재: ${JSON.stringify(etfOnlyMixedBook.warnings)}`);
    assert.equal(etfUnvaluedWarn.includes('122630'), true, '미평가 ETF 122630 포함');
    assert.equal(etfUnvaluedWarn.includes('069500'), false, '정상 평가된 ETF 069500 미포함');
    assert.equal(
      etfOnlyMixedBook.warnings.some((w) => w.includes('보유 주식(')),
      false,
      '미평가 일반 주식이 없으면 주식 미평가 경고가 중복 출력되지 않아야 한다',
    );

    // (2) 정상 평가 보유 ETF(069500) + 미평가 보유 ETF(122630) + 미평가 보유 주식(000660) 동시 존재
    const bothMixedBook = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-r2-minor-2',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection({
        positions: [
          { code: '069500', name: 'KODEX 200', qty: 2, average: 83_250, price: 83_250 },
          { code: '122630', name: 'KODEX 레버리지', qty: 3, average: 0, price: null },
          { code: '000660', name: 'SK하이닉스', qty: 5, average: 0, price: null },
        ],
      }),
    });
    const stockUnvaluedWarn = bothMixedBook.warnings.find((w) =>
      w.includes('평가단가를 확인할 수 없어'),
    )!;
    assert.ok(stockUnvaluedWarn, `주식 미평가 경고 존재: ${JSON.stringify(bothMixedBook.warnings)}`);
    assert.equal(stockUnvaluedWarn.includes('000660'), true, '미평가 주식 000660 포함');
    assert.equal(stockUnvaluedWarn.includes('122630'), false, '미평가 ETF 122630 중복 미포함');
    assert.equal(stockUnvaluedWarn.includes('069500'), false, '정상 평가 ETF 069500 미포함');
    assert.equal(
      stockUnvaluedWarn.includes('포트폴리오 전역 신규 배분을 보수적으로 차단합니다.'),
      true,
      `전역 차단 동작과 경고 문구 정합: ${stockUnvaluedWarn}`,
    );
  }),
);

test('401-2-417B. summarizeEtfWeightsFailure 단방향 선형 태그 제거 및 24자 미만 점(.) 분절 민감 토큰 마스킹·가독성 균형을 검증한다', () => {
  // IMPORTANT: Infisical 시크릿 스캐너 오탐을 방지하기 위해 합성 JWT·키 픽스처는 런타임에 조립한다.
  const prevEnvSecret = process.env.KIS_APP_SECRET;
  const runtimeEnvSecret = ['ENV', 'MID', 'SECRET', '987654'].join('_');
  process.env.KIS_APP_SECRET = runtimeEnvSecret;
  try {
    // 1) 단방향 선형 `<...>` 스캔: 정상 HTML 태그, 중첩 `<script<script>>`, 반복 미종결 `<a<a...` 적대적 입력을 O(n)에 제거하고 `<` 잔존 0건
    const htmlWrappedErr = new Error('<html><body><h1>502 Bad Gateway</h1><script<script>>LEAK_TAG</body><unclosed_tail_secret');
    const htmlSummary = summarizeEtfWeightsFailure(htmlWrappedErr);
    assert.equal(htmlSummary.includes('<'), false, htmlSummary);
    assert.equal(htmlSummary.includes('unclosed_tail_secret'), false, htmlSummary);
    assert.equal(htmlSummary.includes('502 Bad Gateway'), true, htmlSummary);

    const adversarialAngles = new Error('Gateway error ' + '<a'.repeat(5_000));
    const t0 = Date.now();
    const advSummary = summarizeEtfWeightsFailure(adversarialAngles);
    assert.ok(Date.now() - t0 < 500, '선형 스캔은 지연 없이 완료되어야 한다');
    assert.equal(advSummary.includes('<'), false, advSummary);
    assert.equal(advSummary, 'request_failed(Gateway error)');

    // 2) 개별 세그먼트가 모두 24자 미만인 점(.) 분절 민감 토큰(단축 JWT, Base64 패딩, 서명 키, 스킴 없는 내부 호스트, 부분 ENV 치환 잔여물) 마스킹
    const jwtSeg1 = ['eyJh', 'bGci', 'OiJI', 'UzI1', 'NiJ9'].join(''); // 20자 (< 24)
    const jwtSeg2 = ['eyJ1', 'c2Vy', 'Ijoi', 'YWRt', 'aW4i'].join(''); // 20자 (< 24)
    const jwtSeg3 = ['SflK', 'xwRJ', 'SMeK', 'KF2Q', 'T4fw'].join(''); // 20자 (< 24)
    const shortSegJwt = `${jwtSeg1}.${jwtSeg2}.${jwtSeg3}`;
    const ultraShortJwt = `${['eyJh', 'bGci'].join('')}.${['eyJ1', 'fQ'].join('')}.s1g9`; // 총 19자 (< 24)
    const shortSignedKey = ['Ab9x', 'K2mP'].join('') + '.' + ['Qr7v', 'L4nZ'].join(''); // 8.8 = 17자 (< 24)
    const shortPrefixedKey = ['sk', 'live', '9a8b'].join('_') + '.' + ['7c6d', '5e4f'].join(''); // 17자 (< 24)
    const shortPaddedDot = ['Ab9x', 'K2=='].join('') + '.' + ['Qr7v', 'L4=='].join(''); // 17자 (< 24)
    const bareHost = ['openapivts', 'koreainvestment', 'com'].join('.'); // 10.15.3 (세그먼트당 < 24, 총 28자)
    const partialEnvCompound = `hdr12abc.${runtimeEnvSecret}.tail98xyz`;
    const ipv4Internal = ['10', '0', '12', '34'].join('.');
    const ipv4Lan = ['192', '168', '0', '5'].join('.');
    const internalLocalHost = ['kis-int', 'corp', 'local'].join('.');
    const internalLanHost = ['gw-node1', 'lan'].join('.');
    const internalSvcHost = ['order-api', 'internal'].join('.');
    const internalCorpHost = ['broker-gw', 'corp'].join('.');
    const sessionNodeToken = ['JSESSIONID', '4F2A9B1C'].join('.');
    const hexPairToken = ['7f3a9c', '1b2e4d'].join('.');

    for (const [label, rawToken, probes] of [
      ['shortSegJwt', shortSegJwt, [jwtSeg1, jwtSeg2, jwtSeg3]],
      ['ultraShortJwt', ultraShortJwt, ['eyJhbGci', 's1g9']],
      ['shortSignedKey', shortSignedKey, ['Ab9xK2mP', 'Qr7vL4nZ']],
      ['shortPrefixedKey', shortPrefixedKey, ['9a8b', '7c6d5e4f']],
      ['shortPaddedDot', shortPaddedDot, ['Ab9xK2', 'Qr7vL4']],
      ['bareHost', bareHost, ['openapivts', 'koreainvestment']],
      ['partialEnvCompound', partialEnvCompound, ['hdr12abc', runtimeEnvSecret, 'tail98xyz']],
      ['ipv4Internal', ipv4Internal, ['10.0.12.34']],
      ['ipv4Lan', ipv4Lan, ['192.168.0.5']],
      ['internalLocalHost', internalLocalHost, ['kis-int', 'corp.local']],
      ['internalLanHost', internalLanHost, ['gw-node1']],
      ['internalSvcHost', internalSvcHost, ['order-api']],
      ['internalCorpHost', internalCorpHost, ['broker-gw']],
      ['sessionNodeToken', sessionNodeToken, ['JSESSIONID', '4F2A9B1C']],
      ['hexPairToken', hexPairToken, ['7f3a9c', '1b2e4d']],
      ['dotKisAccount', '50123456.01', ['50123456']],
      ['dotBankAccount', '110.234.567890', ['567890']],
      ['shortJwt5CharHdr', `${['eyJ', '0e'].join('')}.${['eyJ', '1c'].join('')}.s9`, ['eyJ0e', 'eyJ1c']],
      ['midJwtFragment', `hdr.${['eyJ1', 'c2Vy'].join('')}.sig`, ['eyJ1c2Vy']],
    ] as const) {
      const out = summarizeEtfWeightsFailure(new Error(`Upstream error ${rawToken}.`));
      for (const probe of probes) {
        assert.equal(out.includes(probe), false, `${label} 유출 감지(${probe}): ${out}`);
      }
      assert.equal(out.includes('[REDACTED]'), true, `${label} 마스킹 마커 누락: ${out}`);
    }

    // 3) 정상 실패 사유(HTTP 500, 0.995, 99.5%, v1.2.3, res.body.getReader 등) 100% 보존 검증
    for (const readableMsg of [
      'HTTP 500',
      '0.995',
      '99.5%',
      'v1.2.3',
      'res.body.getReader',
      'Upstream HTTP 500: weight 0.995 (99.5%) schema v1.2.3 at res.body.getReader',
      'fetch failed: ETIMEDOUT after 5.0s.',
      'TypeError: res.body.getReader is not a function',
      'Invalid ratio 99.42 in output2.0.ratio (schema v1.2.3)',
      'Upstream error err.cause.code ECONNRESET.',
      'KIS gateway auth.failed and token.expired on session.timeout',
    ]) {
      const out = summarizeEtfWeightsFailure(new Error(readableMsg));
      assert.equal(out, `request_failed(${readableMsg})`, `정상 실패 사유 과마스킹 감지: ${out}`);
    }
  } finally {
    if (prevEnvSecret === undefined) {
      delete process.env.KIS_APP_SECRET;
    } else {
      process.env.KIS_APP_SECRET = prevEnvSecret;
    }
  }
});
