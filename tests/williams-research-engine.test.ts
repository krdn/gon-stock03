import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addDays } from '../shared/market-data.ts';
import {
  DEFAULT_WILLIAMS_CONFIG,
  SENSITIVITY_MAX_TREND_MA,
  WILLIAMS_COST_PRESETS,
  applyTickCeil,
  buildCollectionWindow,
  computeDailyNoiseRatio,
  computePostEvalCalendarDays,
  computeRealizedAnnualVolPct,
  computeRequiredWarmupCalendarDays,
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

/** 결정론적 테스트용 일봉 시퀀스 생성기 (기본 `2025-05-15` ~ `2026-12-04` 평일, SMA 120 완전 워밍업 포괄). */
function generateDeterministicBars(startYmd = '20250515', endYmd = '20261204'): WilliamsBarInput[] {
  const bars: WilliamsBarInput[] = [];
  let cursor = startYmd;
  let price = 34_000;
  let idx = 0;

  while (cursor <= endYmd) {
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

test('날짜 정규화·순수 달력 이동·동적 워밍업 수집 창·미래 평가일 조기 차단 헬퍼가 정확히 동작한다', () => {
  assert.equal(normalizeYmd('2026-01-01'), '20260101');
  assert.equal(normalizeYmd('20261130'), '20261130');
  assert.equal(normalizeYmd('2024-02-29'), '20240229');
  assert.equal(normalizeYmd('2026-02-29'), null);
  assert.equal(normalizeYmd('20261301'), null);
  assert.equal(formatYmdIso('20261130'), '2026-11-30');

  for (const base of ['20240228', '20251231', '20260101', '20261130']) {
    for (const delta of [-210, -186, -125, -1, 0, 1, 10, 90]) {
      assert.equal(shiftYmdDays(base, delta), addDays(base, delta));
    }
  }

  // SMA 120 기준 최소 210 달력일 워밍업, SMA 200 기준 동적 확장
  assert.equal(computeRequiredWarmupCalendarDays(120), 210);
  assert.ok(computeRequiredWarmupCalendarDays(200) >= 339);
  assert.equal(computePostEvalCalendarDays(1), 10);
  assert.equal(computePostEvalCalendarDays(10), 26);

  const intradayMs = Date.parse('2026-12-08T10:00:00+09:00');
  assert.equal(kstYmdFromEpochMs(intradayMs), '20261208');
  assert.equal(resolveMaxCollectableYmd(intradayMs), '20261207');

  const postCloseMs = Date.parse('2026-12-08T16:00:00+09:00');
  assert.equal(resolveMaxCollectableYmd(postCloseMs), '20261208');

  // 기본 동적 수집 창 (210일 전 = 20250605, 10일 후 = 20261210 -> maxCollectable 20261208 클램프)
  const winDefault = buildCollectionWindow('2026-01-01', '2026-11-30', '20261208');
  assert.deepEqual(winDefault, { from: '20250605', to: '20261208' });

  const winClamped = buildCollectionWindow('2026-01-01', '2026-11-30', '20261202', 210, 10);
  assert.deepEqual(winClamped, { from: '20250605', to: '20261202' });

  // 평가 시작일(evalFrom)이 서버 수집 허용일보다 미래일 때 KIS 호출 전 즉시 예외 발생
  assert.throws(
    () => buildCollectionWindow('2026-12-10', '2026-12-20', '20261205'),
    /수집 가능한 최신 마감일/,
  );
});

test('selectBestStoredRun은 SMA 120 워밍업을 충족하고 quality.state !== failed인 런만 자동 선택하며 passed를 우선한다', () => {
  const runs: DailyRunCandidate[] = [
    {
      id: 'raw-wide',
      code: '069500',
      from: '20250401',
      to: '20261205',
      adjustment: 'raw',
      coverageComplete: true,
      quality: { state: 'passed' },
    },
    {
      id: 'adj-failed-widest',
      code: '069500',
      from: '20250401',
      to: '20261205',
      adjustment: 'adjusted',
      coverageComplete: true,
      quality: { state: 'failed', missingDates: ['20260305'] },
    },
    {
      id: 'adj-short-86bars',
      code: '069500',
      from: '20250825',
      to: '20261205',
      adjustment: 'adjusted',
      coverageComplete: true,
      quality: { state: 'passed' },
    },
    {
      id: 'adj-unverified-full',
      code: '069500',
      from: '20250510',
      to: '20261205',
      adjustment: 'adjusted',
      coverageComplete: true,
      quality: { state: 'unverified' },
    },
    {
      id: 'adj-passed-full',
      code: '069500',
      from: '20250520',
      to: '20261205',
      adjustment: 'adjusted',
      coverageComplete: true,
      quality: { state: 'passed' },
    },
  ];

  // failed 런(20250401)과 단기 워밍업 런(20250825)을 제외하고, 완전 워밍업 중 passed를 unverified보다 우선 선택
  const picked = selectBestStoredRun(runs, '069500', '2026-01-01', '2026-11-30');
  assert.equal(picked.isFullWarmupMatch, true);
  assert.equal(picked.autoSelectedRun?.id, 'adj-passed-full');
  assert.equal(picked.candidateRuns.length, 5);

  // quality.state === 'failed' 런과 단기 런만 있을 때는 자동 선택하지 않음
  const failedAndShortOnly = selectBestStoredRun(
    runs.filter(r => r.id === 'adj-failed-widest' || r.id === 'adj-short-86bars'),
    '069500',
    '2026-01-01',
    '2026-11-30',
  );
  assert.equal(failedAndShortOnly.autoSelectedRun, null);
  assert.equal(failedAndShortOnly.candidateRuns.length, 2);
});

test('preprocessWilliamsBars는 날짜 오름차순 정렬, 중복 날짜 마지막 항목 보존, 비정상 봉 제외 건수 집계를 수행한다', () => {
  const raw: WilliamsBarInput[] = [
    { date: '20260105', open: 100, high: 110, low: 95, close: 105, volume: 1000 },
    { date: '20260102', open: 100, high: 108, low: 98, close: 101, volume: 500 },
    { date: '20260102', open: 100, high: 109, low: 99, close: 104, volume: 700 },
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
  assert.equal(applyTickCeil(35_121.3, 'none'), 35_121.3);

  assert.equal(applyTickCeil(1_998.2, 'etf'), 1_999);
  assert.equal(applyTickCeil(2_000, 'etf'), 2_000);
  assert.equal(applyTickCeil(2_000.1, 'etf'), 2_005);
  assert.equal(applyTickCeil(35_121, 'etf'), 35_125);
  assert.equal(applyTickCeil(30_005 + 1e-12, 'etf'), 30_005);

  assert.equal(applyTickCeil(1_500.1, 'krx_stock'), 1_501);
  assert.equal(applyTickCeil(3_451, 'krx_stock'), 3_455);
  assert.equal(applyTickCeil(15_201, 'krx_stock'), 15_210);
  assert.equal(applyTickCeil(35_201, 'krx_stock'), 35_250);
  assert.equal(applyTickCeil(75_001, 'krx_stock'), 75_100);
  assert.equal(applyTickCeil(320_100, 'krx_stock'), 320_500);
  assert.equal(applyTickCeil(500_001, 'krx_stock'), 501_000);
});

test('일별 노이즈 비율·실현 변동성(인덱스 슬라이스)·수수료 반올림 현금 비음수 불변식을 검증한다', () => {
  assert.equal(computeDailyNoiseRatio({ open: 100, high: 100, low: 100, close: 100 }), 0.5);
  assert.equal(computeDailyNoiseRatio({ open: 100, high: 120, low: 100, close: 120 }), 0);
  assert.equal(computeDailyNoiseRatio({ open: 110, high: 120, low: 100, close: 110 }), 1);

  const steadyBars = [100, 101, 102.01, 103.0301].map((c, i) => ({
    date: `2026010${i + 1}`,
    open: c,
    high: c,
    low: c,
    close: c,
    volume: 100,
  }));
  assert.ok(computeRealizedAnnualVolPct(steadyBars, 3) < 1e-9);

  const altCloses = [100, 101, 99.99, 100.9899, 99.980001, 150];
  const altBars = altCloses.map((c, i) => ({
    date: `2026010${i + 1}`,
    open: c,
    high: c,
    low: c,
    close: c,
    volume: 100,
  }));
  // endExclusive = 5일 때 6번째 봉(150)을 참조하지 않아야 함
  const volPct = computeRealizedAnnualVolPct(altBars, 4, 5);
  assert.ok(Math.abs(volPct - 1 * Math.sqrt(252)) < 1e-6);

  assert.deepEqual(computeSafeBuyOrder(1003, 1003, 1000, 25), { qty: 1, buyFeeWon: 3 });
  const tight = computeSafeBuyOrder(1002.6, 1002.6, 1000, 25);
  assert.equal(tight.qty, 0);
  assert.ok(1002.6 - (tight.qty * 1000 + tight.buyFeeWon) >= 0);
});

test('호가 올림 돌파 경계(high < triggerPrice 미체결)와 기간 말 익일 시가 청산 vs 미청산 추정 비용이 정직하게 동작한다', () => {
  const baseBars: WilliamsBarInput[] = [
    { date: '20251230', open: 30000, high: 30100, low: 30000, close: 30050, volume: 1000 },
    { date: '20260102', open: 30000, high: 30054, low: 29950, close: 30000, volume: 1000 },
    { date: '20261127', open: 30000, high: 30040, low: 29940, close: 30000, volume: 1000 },
    { date: '20261130', open: 30000, high: 30050, low: 29980, close: 30040, volume: 1000 },
  ];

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

  const reportOpen = runWilliamsResearch(baseBars, {
    evalFrom: '20260101',
    evalTo: '20261130',
    useAdaptiveNoise: false,
    fixedK: 0.52,
    trendMaPeriod: null,
    feeBps: 2,
    slippageBps: 5,
    tickMode: 'etf',
  });
  assert.equal(reportOpen.strategies.williamsFiltered.tradeCount, 0);
  assert.equal(reportOpen.strategies.williamsRaw.tradeCount, 2);
  assert.equal(reportOpen.strategies.williamsRaw.openPositionAtEnd, true);
  assert.equal(reportOpen.strategies.williamsRaw.trades[1].isOpen, true);
  assert.ok(reportOpen.strategies.williamsRaw.trades[1].estimatedExitFrictionWon > 0);
  assert.ok(
    reportOpen.strategies.williamsRaw.estimatedNetLiquidationEquity <
      reportOpen.strategies.williamsRaw.finalEquity,
  );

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
  assert.equal(rawSettled.estimatedNetLiquidationEquity, rawSettled.finalEquity);
  assert.equal(rawSettled.trades[1].entryDate, '20261130');
  assert.equal(rawSettled.trades[1].exitDate, '20261201');
  assert.equal(rawSettled.trades[1].isOpen, false);
  assert.equal(rawSettled.trades[1].exitRefPrice, 30200);
});

test('SMA 120 완전 워밍업 vs 단기 워밍업 미충족 경고·초반 대기 일수 추적·세금(taxBps) 포함 회계 항등식을 검증한다', () => {
  // 1) 완전 워밍업 (2025-05-15 시작 -> ~165 워밍업 봉 >= 120)
  const fullBars = generateDeterministicBars('20250515', '20261204');
  const fullReport = runWilliamsResearch(fullBars, {
    ...DEFAULT_WILLIAMS_CONFIG,
    evalFrom: '2026-01-01',
    evalTo: '2026-11-30',
    taxBps: 15,
    tickMode: 'krx_stock',
  });

  assert.equal(fullReport.dataSummary.requiredWarmupBars, SENSITIVITY_MAX_TREND_MA);
  assert.equal(fullReport.dataSummary.warmupSufficient, true);
  assert.ok(fullReport.dataSummary.warmupBarCount >= 135);
  assert.equal(fullReport.sensitivity.truncatedCellCount, 0);
  assert.ok(fullReport.sensitivity.colHeaders.every(c => c.warmupWaitEvalDays === 0));
  assert.ok(fullReport.sensitivity.cells.every(c => c.warmupWaitEvalDays === 0));
  assert.equal(WILLIAMS_COST_PRESETS.length, 4);

  for (const strat of fullReport.strategyList) {
    const sumTradePnl = strat.trades.reduce((s, t) => s + t.netProfitWon, 0);
    assert.ok(
      Math.abs(fullReport.config.capital + sumTradePnl - strat.finalEquity) < 1e-4,
      `${strat.id} trade PnL conservation mismatch`,
    );
    assert.equal(strat.winCount + strat.lossCount + strat.flatCount, strat.tradeCount);
    if (strat.tradeCount > 0) {
      assert.ok(strat.totalTaxWon > 0, `${strat.id} expected positive sell tax`);
    }

    const sumMonthlyProfit = strat.monthlyReturns.reduce((s, m) => s + m.profitWon, 0);
    const sumMonthlyTrades = strat.monthlyReturns.reduce((s, m) => s + m.tradeCount, 0);
    assert.ok(Math.abs(sumMonthlyProfit - strat.netProfitWon) < 1e-4);
    assert.equal(sumMonthlyTrades, strat.tradeCount);

    const compounded =
      (strat.monthlyReturns.reduce((acc, m) => acc * (1 + m.returnPct / 100), 1) - 1) * 100;
    assert.ok(Math.abs(compounded - strat.returnPct) < 1e-6);
  }

  // 30조합 격자 내 전략 2·전략 3 일치 검증
  const cellRaw = fullReport.sensitivity.cells.find(
    c => c.rowId === 'k_0.5' && c.colId === 'none',
  )!;
  assert.ok(Math.abs(cellRaw.returnPct - fullReport.strategies.williamsRaw.returnPct) < 1e-9);
  const cellFiltered = fullReport.sensitivity.cells.find(
    c => c.rowId === 'adaptive_noise' && c.colId === 'sma_20',
  )!;
  assert.ok(
    Math.abs(cellFiltered.returnPct - fullReport.strategies.williamsFiltered.returnPct) < 1e-9,
  );

  // 2) 단기 워밍업 (2025-09-01 시작 -> ~87 워밍업 봉 < 120): SMA 120 열 미충족 정확 감지
  const shortBars = generateDeterministicBars('20250901', '20261204');
  const shortReport = runWilliamsResearch(shortBars, {
    ...DEFAULT_WILLIAMS_CONFIG,
    evalFrom: '2026-01-01',
    evalTo: '2026-11-30',
  });
  assert.equal(shortReport.dataSummary.strategyWarmupSufficient, true);
  assert.equal(shortReport.dataSummary.warmupSufficient, false);
  assert.equal(shortReport.sensitivity.truncatedCellCount, 6);
  const sma120Col = shortReport.sensitivity.colHeaders.find(c => c.id === 'sma_120')!;
  assert.equal(sma120Col.warmupWaitEvalDays, 120 - shortReport.dataSummary.warmupBarCount);
  assert.ok(sma120Col.warmupWaitEvalDays > 25);
  assert.ok(sma120Col.effectiveStartDate !== null && sma120Col.effectiveStartDate > '20260115');
  assert.match(shortReport.verdict.overfitDetail, /워밍업 부족/);
});

test('돌파 거래 0건(0.00%)일 때 순손실이 아닌 미체결·보합(neutral_no_trades)과 중립 셀로 정직하게 판정한다', () => {
  // 모든 봉의 고가 === 저가 === 시가 === 종가 -> prevRange === 0 -> 전 전략·30조합 체결 0건
  const flatBars: WilliamsBarInput[] = [];
  let d = '20250601';
  while (d <= '20260301') {
    flatBars.push({
      date: d,
      open: 35_000,
      high: 35_000,
      low: 35_000,
      close: 35_000,
      volume: 1000,
    });
    d = addDays(d, 1);
  }

  const rep = runWilliamsResearch(flatBars, {
    evalFrom: '20260101',
    evalTo: '20260228',
  });

  assert.equal(rep.verdict.tone, 'neutral_no_trades');
  assert.match(rep.verdict.badgeLabel, /보합/);
  assert.doesNotMatch(rep.verdict.headline, /순손실/);
  assert.match(rep.verdict.overfitLabel, /미체결·보합/);
  assert.equal(rep.sensitivity.positiveCount, 0);
  assert.equal(rep.sensitivity.lossCount, 0);
  assert.equal(rep.sensitivity.neutralCount, 30);
  assert.equal(rep.sensitivity.zeroTradeCount, 30);
  assert.ok(rep.sensitivity.cells.every(c => c.isNeutral && !c.isLoss && !c.beatsZero));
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
