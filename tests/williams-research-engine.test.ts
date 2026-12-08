import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addDays } from '../shared/market-data.ts';
import {
  DEFAULT_WILLIAMS_CONFIG,
  WILLIAMS_COST_PRESETS,
  applyTickCeil,
  buildCollectionWindow,
  computeDailyNoiseRatio,
  computeRealizedAnnualVolPct,
  computeSafeBuyOrder,
  formatYmdIso,
  kstYmdFromEpochMs,
  normalizeYmd,
  preprocessWilliamsBars,
  resolveMaxCollectableYmd,
  runWilliamsResearch,
  selectBestStoredRun,
  shiftYmdDays,
  type DailyRunCandidate,
  type WilliamsBarInput,
} from '../src/pages/williams-research-engine.ts';

/** 결정론적 테스트용 일봉 시퀀스 생성기 (`2025-09-01` ~ `2026-12-04` 평일). */
function generateDeterministicBars(): WilliamsBarInput[] {
  const bars: WilliamsBarInput[] = [];
  let cursor = '20250901';
  let price = 34_000;
  let idx = 0;

  while (cursor <= '20261204') {
    // 평일만 생성 (1970-01-01 목요일 기준 요일 산술)
    const [y, m, d] = [
      Number(cursor.slice(0, 4)),
      Number(cursor.slice(4, 6)),
      Number(cursor.slice(6, 8)),
    ];
    const utcDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (utcDay !== 0 && utcDay !== 6) {
      const wave = Math.sin(idx * 0.23) * 420 + (idx % 5 === 0 ? 310 : -85) + 45;
      const open = Math.round(price / 5) * 5;
      const close = Math.max(5000, Math.round((open + wave) / 5) * 5);
      const high = Math.max(open, close) + 180 + (idx % 4) * 95;
      const low = Math.max(1000, Math.min(open, close) - (110 + (idx % 3) * 60));
      bars.push({
        date: cursor,
        open,
        high,
        low,
        close,
        volume: 1_500_000 + (idx % 7) * 120_000,
      });
      price = close + (idx % 2 === 0 ? 35 : -20);
      idx += 1;
    }
    cursor = addDays(cursor, 1);
  }
  return bars;
}

test('날짜 정규화·순수 달력 이동·서울 기준 수집 상한 헬퍼가 윤년과 장 마감 버퍼를 정확히 처리한다', () => {
  assert.equal(normalizeYmd('2026-01-01'), '20260101');
  assert.equal(normalizeYmd('20261130'), '20261130');
  assert.equal(normalizeYmd('2024-02-29'), '20240229'); // 윤년 허용
  assert.equal(normalizeYmd('2026-02-29'), null); // 평년 2월 29일 거부
  assert.equal(normalizeYmd('20261301'), null);
  assert.equal(formatYmdIso('20261130'), '2026-11-30');

  for (const base of ['20240228', '20251231', '20260101', '20261130']) {
    for (const delta of [-185, -125, -108, -1, 0, 1, 5, 90]) {
      assert.equal(shiftYmdDays(base, delta), addDays(base, delta));
    }
  }

  // 2026-12-08 10:00 KST (장중 -> 마감 전이므로 전일 20261207 반환)
  const intradayMs = Date.parse('2026-12-08T10:00:00+09:00');
  assert.equal(kstYmdFromEpochMs(intradayMs), '20261208');
  assert.equal(resolveMaxCollectableYmd(intradayMs), '20261207');

  // 2026-12-08 16:00 KST (정규장 마감 + 10분 버퍼 이후 -> 당일 20261208 허용)
  const postCloseMs = Date.parse('2026-12-08T16:00:00+09:00');
  assert.equal(resolveMaxCollectableYmd(postCloseMs), '20261208');

  const win1 = buildCollectionWindow('2026-01-01', '2026-11-30', '20261208', 125, 5);
  assert.deepEqual(win1, { from: '20250829', to: '20261205' });

  // maxCollectableYmd보다 미래 종료일은 안전하게 클램프
  const winClamped = buildCollectionWindow('2026-01-01', '2026-11-30', '20261202', 125, 5);
  assert.deepEqual(winClamped, { from: '20250829', to: '20261202' });
});

test('selectBestStoredRun은 워밍업과 평가 종료일을 모두 포괄하는 가장 넓은 수정주가 완료 런만 자동 선택한다', () => {
  const runs: DailyRunCandidate[] = [
    {
      id: 'raw-wide',
      code: '069500',
      from: '20250601',
      to: '20261205',
      adjustment: 'raw',
      coverageComplete: true,
    },
    {
      id: 'adj-partial',
      code: '069500',
      from: '20250801',
      to: '20261205',
      adjustment: 'adjusted',
      coverageComplete: false,
    },
    {
      id: 'adj-narrow',
      code: '069500',
      from: '20250901',
      to: '20261130',
      adjustment: 'adjusted',
      coverageComplete: true,
    },
    {
      id: 'adj-widest',
      code: '069500',
      from: '20250820',
      to: '20261205',
      adjustment: 'adjusted',
      coverageComplete: true,
    },
  ];

  const picked = selectBestStoredRun(runs, '069500', '2026-01-01', '2026-11-30');
  assert.equal(picked.isFullWarmupMatch, true);
  assert.equal(picked.autoSelectedRun?.id, 'adj-widest');
  assert.equal(picked.candidateRuns.length, 4);

  // 워밍업 부족(2026-01-02 시작)만 있을 때는 자동 선택하지 않고 후보 드롭다운에만 남긴다
  const shortOnly = selectBestStoredRun(
    [
      {
        id: 'adj-no-warmup',
        code: '069500',
        from: '20260102',
        to: '20261130',
        adjustment: 'adjusted',
        coverageComplete: true,
      },
    ],
    '069500',
    '2026-01-01',
    '2026-11-30',
  );
  assert.equal(shortOnly.autoSelectedRun, null);
  assert.equal(shortOnly.candidateRuns.length, 1);
});

test('preprocessWilliamsBars는 날짜 오름차순 정렬, 중복 날짜 마지막 항목 보존, 비정상 봉 제외 건수 집계를 수행한다', () => {
  const raw: WilliamsBarInput[] = [
    { date: '20260105', open: 100, high: 110, low: 95, close: 105, volume: 1000 },
    { date: '20260102', open: 100, high: 108, low: 98, close: 101, volume: 500 },
    // 동일 날짜 중복 -> 마지막 항목(close: 104) 우선
    { date: '2026-01-02', open: 100, high: 109, low: 99, close: 104, volume: 700 },
    // 비정상 봉 4건: open<=0, high<max(open,close), low>min(open,close), 잘못된 날짜
    { date: '20260103', open: 0, high: 105, low: 95, close: 100, volume: 100 },
    { date: '20260104', open: 100, high: 102, low: 95, close: 105, volume: 100 },
    { date: '20260106', open: 100, high: 110, low: 101, close: 105, volume: 100 },
    { date: '20260230', open: 100, high: 110, low: 95, close: 105, volume: 100 },
  ];

  const res = preprocessWilliamsBars(raw);
  assert.equal(res.excludedInvalidCount, 4);
  assert.equal(res.duplicateRemovedCount, 1);
  assert.deepEqual(
    res.bars.map(b => ({ date: b.date, close: b.close })),
    [
      { date: '20260102', close: 104 },
      { date: '20260105', close: 105 },
    ],
  );
});

test('applyTickCeil은 ETF 5원/1원 호가와 KRX 주식 7단계 가격대별 호가 올림 및 부동소수점 경계를 정확히 계산한다', () => {
  // 무보정
  assert.equal(applyTickCeil(35_121.3, 'none'), 35_121.3);

  // 국내 ETF: 2,000원 미만 1원 올림, 2,000원 이상 5원 올림
  assert.equal(applyTickCeil(1_998.2, 'etf'), 1_999);
  assert.equal(applyTickCeil(2_000, 'etf'), 2_000);
  assert.equal(applyTickCeil(2_000.1, 'etf'), 2_005);
  assert.equal(applyTickCeil(35_121, 'etf'), 35_125);
  // IEEE-754 미세 부동소수점 오차가 1틱 과대 올림을 유발하지 않아야 함
  assert.equal(applyTickCeil(30_005 + 1e-12, 'etf'), 30_005);

  // KRX 주식 7구간
  assert.equal(applyTickCeil(1_500.1, 'krx_stock'), 1_501); // < 2,000 -> 1원
  assert.equal(applyTickCeil(3_451, 'krx_stock'), 3_455); // < 5,000 -> 5원
  assert.equal(applyTickCeil(15_201, 'krx_stock'), 15_210); // < 20,000 -> 10원
  assert.equal(applyTickCeil(35_201, 'krx_stock'), 35_250); // < 50,000 -> 50원
  assert.equal(applyTickCeil(75_001, 'krx_stock'), 75_100); // < 200,000 -> 100원
  assert.equal(applyTickCeil(320_100, 'krx_stock'), 320_500); // < 500,000 -> 500원
  assert.equal(applyTickCeil(500_001, 'krx_stock'), 501_000); // >= 500,000 -> 1,000원
});

test('일별 노이즈 비율·실현 변동성·수수료 반올림 현금 비음수 불변식(computeSafeBuyOrder)을 검증한다', () => {
  // 폭 0일 때 노이즈 비율 0.5
  assert.equal(computeDailyNoiseRatio({ open: 100, high: 100, low: 100, close: 100 }), 0.5);
  // 장대양봉(시가=저가, 종가=고가) -> 노이즈 0
  assert.equal(computeDailyNoiseRatio({ open: 100, high: 120, low: 100, close: 120 }), 0);
  // 도지(시가=종가) -> 노이즈 1
  assert.equal(computeDailyNoiseRatio({ open: 110, high: 120, low: 100, close: 110 }), 1);

  // 일정 수익률(표준편차 0) -> 실현 변동성 0%
  const steadyBars = [100, 101, 102.01, 103.0301].map((c, i) => ({
    date: `2026010${i + 1}`,
    open: c,
    high: c,
    low: c,
    close: c,
    volume: 100,
  }));
  assert.ok(computeRealizedAnnualVolPct(steadyBars, 3) < 1e-9);

  // 교번 수익률(+1%, -1%, +1%, -1%) -> 모집단 표준편차 = 0.01 -> 0.01 * sqrt(252) * 100
  const altCloses = [100, 101, 99.99, 100.9899, 99.980001];
  const altBars = altCloses.map((c, i) => ({
    date: `2026010${i + 1}`,
    open: c,
    high: c,
    low: c,
    close: c,
    volume: 100,
  }));
  const volPct = computeRealizedAnnualVolPct(altBars, 4);
  assert.ok(Math.abs(volPct - 1 * Math.sqrt(252)) < 1e-6);

  // 수수료 반올림으로 인해 단순 floor 수량이 현금을 1원 초과하는 경계 케이스
  // cash = 1003, price = 1000, feeBps = 25 -> 1주 매수 시 notional=1000, round(2.5)=3 -> 합계 1003 <= 1003 허용
  assert.deepEqual(computeSafeBuyOrder(1003, 1003, 1000, 25), { qty: 1, buyFeeWon: 3 });
  // cash = 1002.6, price = 1000, feeBps = 25 -> floor(1002.6 / 1002.5) = 1이지만 1000 + round(2.5=3) = 1003 > 1002.6이므로 qty=0으로 감산!
  const tight = computeSafeBuyOrder(1002.6, 1002.6, 1000, 25);
  assert.equal(tight.qty, 0);
  assert.ok(1002.6 - (tight.qty * 1000 + tight.buyFeeWon) >= 0);
});

test('호가 올림 돌파 경계(high < triggerPrice 미체결)와 기간 말 익일 시가 청산 vs 미청산 표기가 정직하게 동작한다', () => {
  // prevRange = 30100 - 30000 = 100, K = 0.52 -> rawTarget = 30000 + 52 = 30052
  // ETF 5원 올림 triggerPrice = 30055.
  // Day 1(20260102): high = 30054 (< 30055) -> 원시 목표가(30052)는 넘었지만 5원 호가 올림 목표가(30055) 미달이므로 미체결!
  // Day 2(20261127): high = 30040 -> 미돌파, 자체 range = 30040 - 29940 = 100
  // Day 3(20261130 = evalTo): prevRange = 100, K = 0.5 -> rawTarget = 30000 + 50 = 30050, high = 30050 -> 정확 체결!
  const baseBars: WilliamsBarInput[] = [
    { date: '20251230', open: 30000, high: 30100, low: 30000, close: 30050, volume: 1000 },
    { date: '20260102', open: 30000, high: 30054, low: 29950, close: 30000, volume: 1000 },
    { date: '20261127', open: 30000, high: 30040, low: 29940, close: 30000, volume: 1000 },
    { date: '20261130', open: 30000, high: 30050, low: 29980, close: 30040, volume: 1000 },
  ];

  // 0) 무보정('none')일 때는 20260102(rawTarget 30052 <= high 30054)가 체결되지만, ETF 5원 보정('etf')일 때는 30055 미달로 미체결됨을 대조 검증
  const reportNoTick = runWilliamsResearch(baseBars, {
    evalFrom: '20260101',
    evalTo: '20261130',
    useAdaptiveNoise: false,
    fixedK: 0.52,
    trendMaPeriod: null,
    feeBps: 0,
    slippageBps: 0,
    tickMode: 'none',
  });
  assert.equal(reportNoTick.strategies.williamsFiltered.tradeCount, 1);

  // 1) ETF 5원 호가 보정 + 20261201 후속 봉이 없을 때 -> 20261130 진입 포지션이 미청산 상태로 종료 (openPositionAtEnd: true)
  const reportOpen = runWilliamsResearch(baseBars, {
    evalFrom: '20260101',
    evalTo: '20261130',
    useAdaptiveNoise: false,
    fixedK: 0.52,
    trendMaPeriod: null,
    feeBps: 0,
    slippageBps: 0,
    tickMode: 'etf',
  });
  assert.equal(reportOpen.strategies.williamsFiltered.tradeCount, 0);
  assert.equal(reportOpen.strategies.williamsRaw.tradeCount, 2);
  assert.equal(reportOpen.strategies.williamsRaw.openPositionAtEnd, true);
  assert.equal(reportOpen.strategies.williamsRaw.trades[1].isOpen, true);

  // 2) 20261201 후속 거래일 봉이 존재할 때 -> 20261201 시가(30200)에서 정상 청산 완결되고 20261201 신규 진입은 차단됨!
  const barsWithPostEval: WilliamsBarInput[] = [
    ...baseBars,
    { date: '20261201', open: 30200, high: 30900, low: 30150, close: 30800, volume: 1000 },
    { date: '20261202', open: 30800, high: 31500, low: 30700, close: 31400, volume: 1000 },
  ];
  const reportSettled = runWilliamsResearch(barsWithPostEval, {
    evalFrom: '20260101',
    evalTo: '20261130',
    useAdaptiveNoise: false,
    fixedK: 0.52,
    trendMaPeriod: null,
    feeBps: 2,
    slippageBps: 5,
    tickMode: 'etf',
  });
  const rawSettled = reportSettled.strategies.williamsRaw;
  assert.equal(rawSettled.tradeCount, 2);
  assert.equal(rawSettled.openPositionAtEnd, false);
  assert.equal(rawSettled.trades[1].entryDate, '20261130');
  assert.equal(rawSettled.trades[1].exitDate, '20261201');
  assert.equal(rawSettled.trades[1].isOpen, false);
  assert.equal(rawSettled.trades[1].exitRefPrice, 30200);
});

test('4자 전략 회계 보존 항등식·월별 분해 합계·30조합 민감도 교차 정합성을 전수 검증한다', () => {
  const bars = generateDeterministicBars();
  const report = runWilliamsResearch(bars, {
    ...DEFAULT_WILLIAMS_CONFIG,
    evalFrom: '2026-01-01',
    evalTo: '2026-11-30',
  });

  assert.equal(report.dataSummary.warmupSufficient, true);
  assert.ok(report.dataSummary.warmupBarCount >= 60);
  assert.ok(report.dataSummary.evalBarCount >= 200);
  assert.deepEqual(report.months, [
    '2026-01',
    '2026-02',
    '2026-03',
    '2026-04',
    '2026-05',
    '2026-06',
    '2026-07',
    '2026-08',
    '2026-09',
    '2026-10',
    '2026-11',
  ]);
  assert.equal(WILLIAMS_COST_PRESETS.length, 4);

  for (const strat of report.strategyList) {
    // 1) 초기자본 + 모든 개별 거래 순손익 합계 === 최종 자산
    const sumTradePnl = strat.trades.reduce((s, t) => s + t.netProfitWon, 0);
    assert.ok(
      Math.abs(report.config.capital + sumTradePnl - strat.finalEquity) < 1e-4,
      `${strat.id} trade PnL conservation mismatch`,
    );

    // 2) 월별 손익 합계 === 총 순손익, 월별 거래 횟수 합계 === 총 거래 횟수
    const sumMonthlyProfit = strat.monthlyReturns.reduce((s, m) => s + m.profitWon, 0);
    const sumMonthlyTrades = strat.monthlyReturns.reduce((s, m) => s + m.tradeCount, 0);
    assert.ok(
      Math.abs(sumMonthlyProfit - strat.netProfitWon) < 1e-4,
      `${strat.id} monthly profit sum mismatch`,
    );
    assert.equal(sumMonthlyTrades, strat.tradeCount);

    // 3) 월별 복리 누적 수익률 === 전체 수익률
    const compounded =
      (strat.monthlyReturns.reduce((acc, m) => acc * (1 + m.returnPct / 100), 1) - 1) * 100;
    assert.ok(
      Math.abs(compounded - strat.returnPct) < 1e-6,
      `${strat.id} monthly compounded return mismatch`,
    );

    // 4) 자산 곡선 내 모든 시점 자산 양수 및 MDD 비음수
    assert.ok(strat.equityCurve.every(pt => pt.equity > 0 && pt.drawdownPct >= 0));
    assert.equal(strat.openPositionAtEnd, false);
  }

  // 5) 30개 조합(6×5) 민감도 격자 크기 및 전략 2·전략 3과의 정확 일치 검증
  assert.equal(report.sensitivity.totalCombinations, 30);
  assert.equal(report.sensitivity.grid.length, 6);
  assert.ok(report.sensitivity.grid.every(row => row.length === 5));

  const cellRaw = report.sensitivity.cells.find(
    c => c.rowId === 'k_0.5' && c.colId === 'none',
  )!;
  assert.ok(Math.abs(cellRaw.returnPct - report.strategies.williamsRaw.returnPct) < 1e-9);
  assert.equal(cellRaw.tradeCount, report.strategies.williamsRaw.tradeCount);

  const cellFiltered = report.sensitivity.cells.find(
    c => c.rowId === 'adaptive_noise' && c.colId === 'sma_20',
  )!;
  assert.ok(Math.abs(cellFiltered.returnPct - report.strategies.williamsFiltered.returnPct) < 1e-9);
  assert.equal(cellFiltered.tradeCount, report.strategies.williamsFiltered.tradeCount);
});

test('신규 리서치 모듈 및 화면 파일에 금지된 기기 시계 직접 호출과 타입/린트 억제 주석이 0건이다', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const targets = [
    'src/pages/williams-research-engine.ts',
    'src/pages/WilliamsResearch.tsx',
  ];
  const forbidden = [
    /\bnew\s+Date\s*\(/,
    /\bDate\.now\s*\(/,
    new RegExp('@' + 'ts-ignore'),
    new RegExp('@' + 'ts-expect-error'),
    new RegExp('eslint-' + 'disable'),
  ];

  for (const rel of targets) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(content),
        false,
        `${rel} contains forbidden pattern: ${String(pattern)}`,
      );
    }
  }
});
