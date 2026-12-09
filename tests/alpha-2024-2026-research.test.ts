import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { createReadOnlyCollectorTransport } from '../scripts/collect-alpha-2024-2026-cache.ts';
import {
  LookAheadViolationError,
  PointInTimeAssetHistory,
  applyEtfTickCeil,
  applyEtfTickFloor,
  buildPointInTimeMacroSnapshot,
  computeAdverseBuyExecPrice,
  computeAdverseSellExecPrice,
  computeSafeIntegerBuyQty,
  interpolateSpot1x2xWeights,
  runPortfolioSimulation,
  type MultiAssetStrategyDefinition,
} from '../shared/research/alpha-2024-2026-engine.ts';
import {
  buildAxis1BiDirectionalBreakoutStrategy,
  buildAxis2CrossAssetMomentumStrategy,
  buildAxis3OversoldMeanReversionStrategy,
  buildAxis4OrthogonalEnsembleStrategy,
  computeOvernightIntradayDecomposition,
  type LoadedFrozenResearchDataset,
} from '../shared/research/alpha-2024-2026-strategies.ts';
import {
  runExpandingWalkForwardOos,
  runPerturbationPlateauTest,
} from '../shared/research/alpha-2024-2026-validation.ts';
import type {
  AlignedAssetSeries,
  BacktestCostAndTaxConfig,
  MacroSeriesMap,
  ResearchDailyBar,
} from '../shared/research/alpha-2024-2026-types.ts';
import { ALPHA_2024_2026_CANDIDATE_SPECS } from '../shared/research/alpha-2024-2026-universe.ts';

function makeSyntheticSeries(
  code: string,
  bars: readonly ResearchDailyBar[],
): AlignedAssetSeries {
  const spec = ALPHA_2024_2026_CANDIDATE_SPECS.find((s) => s.code === code);
  if (!spec) throw new Error(`Unknown spec code: ${code}`);
  return {
    spec,
    actualName: spec.expectedName,
    firstBarDate: bars[0].date,
    lastBarDate: bars[bars.length - 1].date,
    median2023TradingValueWon: 50_000_000_000,
    mean2023TradingValueWon: 50_000_000_000,
    warmupBarsBefore2023: 200,
    warmupBarsBefore2024: 450,
    alignedBars: bars,
  };
}

test('PointInTimeAssetHistory: 당일(t) 및 미래(t+1) 봉 접근 시 즉시 LookAheadViolationError 발생', () => {
  const bars: ResearchDailyBar[] = [
    { date: '20240102', open: 10000, high: 10200, low: 9900, close: 10100, volume: 1000, tradingValue: 1e10 },
    { date: '20240103', open: 10100, high: 10300, low: 10000, close: 10250, volume: 1000, tradingValue: 1e10 },
    { date: '20240104', open: 10250, high: 10500, low: 10200, close: 10400, volume: 1000, tradingValue: 1e10 },
  ];
  const series = makeSyntheticSeries('069500', bars);
  const viewAtDay1 = new PointInTimeAssetHistory(series, 1);

  assert.equal(viewAtDay1.prevBar()?.date, '20240102');
  assert.throws(() => viewAtDay1.barAt(1), LookAheadViolationError);
  assert.throws(() => viewAtDay1.barAt(2), LookAheadViolationError);
});

test('buildPointInTimeMacroSnapshot: SP500/NASDAQCOM/VIXCLS는 T-1 확정치, DGS10은 H.15 지연 보정으로 T-2 이하만 참조', () => {
  const macro: MacroSeriesMap = {
    SP500: [
      { date: '20250502', value: 5600 },
      { date: '20250505', value: 5650 },
      { date: '20250506', value: 5700 },
      { date: '20250507', value: 5800 },
    ],
    NASDAQCOM: [
      { date: '20250505', value: 17800 },
      { date: '20250506', value: 17950 },
      { date: '20250507', value: 18200 },
    ],
    VIXCLS: [
      { date: '20250505', value: 18.5 },
      { date: '20250506', value: 17.2 },
      { date: '20250507', value: 15.0 },
    ],
    DGS10: [
      { date: '20250502', value: 4.25 },
      { date: '20250505', value: 4.31 },
      { date: '20250506', value: 4.39 }, // KRX 2025-05-07 09:00 KST 시점에는 연준 H.15 미공표!
      { date: '20250507', value: 4.45 },
    ],
  };

  const snap = buildPointInTimeMacroSnapshot(macro, '20250507');
  assert.equal(snap.spxLatest?.date, '20250506');
  assert.equal(snap.spxLatest?.value, 5700);
  assert.equal(snap.ndxLatest?.date, '20250506');
  assert.equal(snap.vixLatest?.date, '20250506');

  // DGS10은 20250506(u_{-1})을 건너뛰고 20250505(u_{-2})만 노출해야 한다
  assert.equal(snap.dgs10SkippedUnpublishedDate, '20250506');
  assert.equal(snap.dgs10Latest?.date, '20250505');
  assert.equal(snap.dgs10Latest?.value, 4.31);
  assert.equal(snap.dgs10Prev?.date, '20250502');
});

test('KRX ETF 5원 불리 방향 호가 라운딩(매수 올림, 매도 내림) 및 정수 좌수 cash >= 0 검증', () => {
  assert.equal(applyEtfTickCeil(30000.01), 30005);
  assert.equal(applyEtfTickCeil(30005.0), 30005);
  assert.equal(applyEtfTickFloor(30004.99), 30000);
  assert.equal(applyEtfTickFloor(1999.9), 1999);
  assert.equal(applyEtfTickCeil(1999.1), 2000);

  // 30,001원 매수 시 +5bps 슬리피지 = 30,016.0005 -> 5원 올림 = 30,020원
  assert.equal(computeAdverseBuyExecPrice(30001, 5, true), 30020);
  // 30,001원 매도 시 -5bps 슬리피지 = 29,985.9995 -> 5원 내림 = 29,985원
  assert.equal(computeAdverseSellExecPrice(30001, 5, true), 29985);

  const order = computeSafeIntegerBuyQty(1_000_000, 1_000_000, 30020, 2);
  assert.equal(Number.isInteger(order.qty), true);
  assert.equal(order.totalOutflowWon <= 1_000_000, true);
  assert.equal(1_000_000 - order.totalOutflowWon >= 0, true);
});

test('interpolateSpot1x2xWeights: 현물계좌(cash >= 0) 1x/2x 연속 변동성 타기팅 보간 무결성', () => {
  // L = 28 / 20 = 1.4 -> 1x 60% + 2x 40% (합계 100%, 유효 노출 1*0.6 + 2*0.4 = 1.4x)
  const res14 = interpolateSpot1x2xWeights({
    targetAnnualVolPct: 28,
    realizedAnnualVolPct: 20,
    allow2x: true,
    has2xPair: true,
  });
  assert.ok(Math.abs(res14.effectiveLeverage - 1.4) < 1e-9);
  assert.ok(Math.abs(res14.weight1x - 0.6) < 1e-9);
  assert.ok(Math.abs(res14.weight2x - 0.4) < 1e-9);
  assert.ok(Math.abs(res14.weight1x + res14.weight2x - 1.0) < 1e-9);

  // L = 28 / 40 = 0.7 -> 1x 70% + 2x 0% + 현금 30%
  const res07 = interpolateSpot1x2xWeights({
    targetAnnualVolPct: 28,
    realizedAnnualVolPct: 40,
    allow2x: true,
    has2xPair: true,
  });
  assert.ok(Math.abs(res07.weight1x - 0.7) < 1e-9);
  assert.equal(res07.weight2x, 0);

  // 1x 전용 계좌에서는 저변동성(L > 1)이어도 1x 100%, 2x 0%로 상한 제한
  const res1xOnly = interpolateSpot1x2xWeights({
    targetAnnualVolPct: 28,
    realizedAnnualVolPct: 14,
    allow2x: false,
    has2xPair: true,
  });
  assert.equal(res1xOnly.weight1x, 1.0);
  assert.equal(res1xOnly.weight2x, 0);
});

test('장중 변동성 돌파 고정 현금 슬롯 불변식: 미체결 후보의 현금이 체결 후보로 사후 전용되지 않음', () => {
  const dates = ['20240102', '20240103', '20240104'];
  // 후보 A(069500): Day 1(20240103)에 고가가 낮아 돌파 미체결
  const barsA: ResearchDailyBar[] = [
    { date: '20240102', open: 30000, high: 30400, low: 29600, close: 30000, volume: 100000, tradingValue: 5e10 },
    { date: '20240103', open: 30000, high: 30100, low: 29900, close: 30050, volume: 100000, tradingValue: 5e10 },
    { date: '20240104', open: 30050, high: 30200, low: 29950, close: 30100, volume: 100000, tradingValue: 5e10 },
  ];
  // 후보 B(229200): Day 1(20240103)에 고가가 돌파 기준가(10000 + 0.5*400 = 10200)를 상회하여 체결
  const barsB: ResearchDailyBar[] = [
    { date: '20240102', open: 10000, high: 10200, low: 9800, close: 10000, volume: 100000, tradingValue: 5e10 },
    { date: '20240103', open: 10000, high: 10500, low: 9950, close: 10400, volume: 100000, tradingValue: 5e10 },
    { date: '20240104', open: 10400, high: 10450, low: 10300, close: 10350, volume: 100000, tradingValue: 5e10 },
  ];

  const assets = new Map<string, AlignedAssetSeries>([
    ['069500', makeSyntheticSeries('069500', barsA)],
    ['229200', makeSyntheticSeries('229200', barsB)],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };
  const baseConfig: BacktestCostAndTaxConfig = {
    initialCapitalWon: 100_000_000,
    feeBps: 2,
    slippageBps: 5,
    adverseEtfTickRounding: true,
    taxMode: 'pretax',
  };

  const makeSlotStrategy = (order: readonly [string, string]): MultiAssetStrategyDefinition => ({
    id: `slot_test_${order.join('_')}`,
    label: '슬롯 테스트',
    axis: 'axis1_breakout',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx) => {
      if (ctx.evalDate !== '20240103') return { openTargetWeights: null };
      return {
        openTargetWeights: null,
        intradayBreakoutSlots: [
          { code: order[0], slotCashFraction: 0.5, k: 0.5, exitAtSameDayClose: true },
          { code: order[1], slotCashFraction: 0.5, k: 0.5, exitAtSameDayClose: true },
        ],
      };
    },
  });

  const resAB = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['069500', '229200'],
    macro: emptyMacro,
    strategy: makeSlotStrategy(['069500', '229200']),
    evalFrom: '20240103',
    evalTo: '20240104',
    costAndTax: baseConfig,
  });
  const resBA = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['069500', '229200'],
    macro: emptyMacro,
    strategy: makeSlotStrategy(['229200', '069500']),
    evalFrom: '20240103',
    evalTo: '20240104',
    costAndTax: baseConfig,
  });

  // 229200 매수 체결금액은 반드시 본인의 50% 고정 슬롯(50,000,000원) 이내여야 하며 순서와 무관하게 100% 일치해야 한다
  const buyAB = resAB.trades.find((t) => t.side === 'buy');
  const buyBA = resBA.trades.find((t) => t.side === 'buy');
  assert.ok(buyAB);
  assert.ok(buyBA);
  assert.equal(buyAB.code, '229200');
  assert.ok(buyAB.grossNotionalWon + buyAB.feeWon <= 50_000_000);
  assert.equal(buyAB.qty, buyBA.qty);
  assert.equal(resAB.finalEquityWon, resBA.finalEquityWon);
});

test('세금 회계 검증: 국내주식형 비과세(0%) vs 일반계좌 건별 15.4%(손실 미상계) vs ISA 연간 통산 9.9%', () => {
  const dates = ['20240102', '20240103', '20240104', '20240105'];
  // 133690 (해외주식형 과세 ETF):
  // Trade 1 (0102 매수 10,000 -> 0103 매도 12,000: 약 +20% 이익)
  // Trade 2 (0104 매수 12,000 -> 0105 매도 10,000: 약 -16.7% 손실 -> 총 세전 손익 거의 0)
  const taxableBars: ResearchDailyBar[] = [
    { date: '20240102', open: 10000, high: 10100, low: 9900, close: 10000, volume: 100000, tradingValue: 5e10 },
    { date: '20240103', open: 12000, high: 12100, low: 11900, close: 12000, volume: 100000, tradingValue: 5e10 },
    { date: '20240104', open: 12000, high: 12100, low: 11900, close: 12000, volume: 100000, tradingValue: 5e10 },
    { date: '20240105', open: 10000, high: 10100, low: 9900, close: 10000, volume: 100000, tradingValue: 5e10 },
  ];
  // 069500 (국내주식형 비과세 ETF): 동일 가격 궤적
  const exemptBars: ResearchDailyBar[] = taxableBars.map((b) => ({ ...b }));

  const assets = new Map<string, AlignedAssetSeries>([
    ['133690', makeSyntheticSeries('133690', taxableBars)],
    ['069500', makeSyntheticSeries('069500', exemptBars)],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  const makeWinThenLoseStrategy = (code: string): MultiAssetStrategyDefinition => ({
    id: `tax_${code}`,
    label: '세금 검증',
    axis: 'axis2_momentum',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx) => {
      if (ctx.evalDate === '20240102') return { openTargetWeights: { [code]: 1.0 } };
      if (ctx.evalDate === '20240103') return { openTargetWeights: {} };
      if (ctx.evalDate === '20240104') return { openTargetWeights: { [code]: 1.0 } };
      if (ctx.evalDate === '20240105') return { openTargetWeights: {} };
      return { openTargetWeights: null };
    },
  });

  const runMode = (code: string, taxMode: BacktestCostAndTaxConfig['taxMode']) =>
    runPortfolioSimulation({
      calendarDates: dates,
      assetsByCode: assets,
      eligibleCodes: [code],
      macro: emptyMacro,
      strategy: makeWinThenLoseStrategy(code),
      evalFrom: '20240102',
      evalTo: '20240105',
      costAndTax: {
        initialCapitalWon: 100_000_000,
        feeBps: 0,
        slippageBps: 0,
        adverseEtfTickRounding: false,
        taxMode,
      },
    });

  // 1) 국내 순수 주식형(069500)은 일반계좌에서도 세금 0원
  const exemptGeneral = runMode('069500', 'general_15_4');
  assert.equal(exemptGeneral.totalTaxWon, 0);

  // 2) 과세 ETF(133690)는 세전 총손익이 0원이어도(+20,000,000 후 -20,000,000) 일반계좌에서 첫 이익 건에 15.4% 원천징수 후 환급 없음!
  const taxablePretax = runMode('133690', 'pretax');
  const taxableGeneral = runMode('133690', 'general_15_4');
  const taxableIsa = runMode('133690', 'isa_9_9');

  assert.equal(taxablePretax.totalTaxWon, 0);
  assert.equal(taxablePretax.finalEquityWon, 100_000_000);

  // 첫 매도 차익 20,000,000원 * 15.4% = 3,080,000원 원천징수
  assert.equal(taxableGeneral.totalTaxWon, 3_080_000);
  assert.ok(taxableGeneral.finalEquityWon < taxablePretax.finalEquityWon);

  // ISA에서는 연간 이익(+20M)과 손실(-20M)이 손익통산되어 연간 과세순익 0원 <= 200만 원 비과세 -> 세금 0원!
  assert.equal(taxableIsa.totalTaxWon, 0);
  assert.equal(taxableIsa.finalEquityWon, 100_000_000);
});

test('createReadOnlyCollectorTransport: KIS 주문·정정·취소·잔고 및 운영 포트 호출을 즉시 Fail-Closed 차단', async () => {
  let upstreamCalled = false;
  const { transport } = createReadOnlyCollectorTransport(async () => {
    upstreamCalled = true;
    return new Response('{}', { status: 200 });
  });

  // 주문 POST 차단
  await assert.rejects(
    () =>
      transport('https://openapivts.koreainvestment.com:29443/uapi/domestic-stock/v1/trading/order-cash', {
        method: 'POST',
      }),
    /READ_ONLY_FIREWALL_BLOCKED/,
  );
  // 잔고 GET 차단
  await assert.rejects(
    () =>
      transport('https://openapivts.koreainvestment.com:29443/uapi/domestic-stock/v1/trading/inquire-balance', {
        method: 'GET',
      }),
    /READ_ONLY_FIREWALL_BLOCKED/,
  );
  // 로컬 상시 운영 서버(4303/4304) 접근 차단
  await assert.rejects(
    () => transport('http://127.0.0.1:4304/api/state', { method: 'GET' }),
    /READ_ONLY_FIREWALL_BLOCKED/,
  );
  assert.equal(upstreamCalled, false);
});

test('computeOvernightIntradayDecomposition: (1 + 오버나잇) * (1 + 장중) === (1 + 종가대종가) 항등식 검증', () => {
  const bars: ResearchDailyBar[] = [
    { date: '20231228', open: 10000, high: 10100, low: 9900, close: 10000, volume: 10000, tradingValue: 1e9 },
    { date: '20240102', open: 10200, high: 10600, low: 10100, close: 10500, volume: 10000, tradingValue: 1e9 },
    { date: '20240103', open: 10400, high: 10500, low: 10000, close: 10100, volume: 10000, tradingValue: 1e9 },
  ];
  const series = makeSyntheticSeries('069500', bars);
  const [decomp2024] = computeOvernightIntradayDecomposition(series, [2024]);
  const lhs =
    (1 + decomp2024.rawOvernightReturnPct / 100) * (1 + decomp2024.rawIntradayReturnPct / 100);
  const rhs = 1 + decomp2024.closeToCloseReturnPct / 100;
  assert.ok(Math.abs(lhs - rhs) < 1e-10);
});

test('축 1~4 전략 및 Rolling Walk-Forward OOS · 섭동 테스트가 미래참조 0건 · cash >= 0으로 완결 동작', () => {
  // 2022~2026 5개년 합성 거래일 생성 (연도당 220일 = 총 1,100봉)
  const years = [2022, 2023, 2024, 2025, 2026];
  const dates: string[] = [];
  for (const y of years) {
    for (let m = 1; m <= 11; m++) {
      for (let d = 1; d <= 20; d++) {
        dates.push(`${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`);
      }
    }
  }

  // 069500 (상승-하락 사이클), 122630 (2x), 114800 (-1x), 252670 (-2x), 133690 (미국 나스닥 상승)
  const buildPath = (driftFn: (idx: number) => number, startPrice = 20000): ResearchDailyBar[] => {
    let p = startPrice;
    return dates.map((date, idx) => {
      const r = driftFn(idx);
      const open = Math.max(2000, Math.round(p * (1 + r * 0.3)));
      const close = Math.max(2000, Math.round(p * (1 + r)));
      const high = Math.max(open, close) + 150;
      const low = Math.max(1000, Math.min(open, close) - 150);
      p = close;
      return { date, open, high, low, close, volume: 1_000_000, tradingValue: 30_000_000_000 };
    });
  };

  const rKospi = (idx: number) => (Math.sin(idx / 35) >= 0 ? 0.0025 : -0.0025);
  const bars069500 = buildPath(rKospi, 30000);
  const bars122630 = buildPath((i) => rKospi(i) * 1.9, 15000);
  const bars114800 = buildPath((i) => -rKospi(i) * 0.95, 7000);
  const bars252670 = buildPath((i) => -rKospi(i) * 1.85, 5000);
  const bars229200 = buildPath((i) => rKospi(i) * 1.1, 12000);
  const bars133690 = buildPath((i) => (i % 9 === 0 ? -0.012 : 0.003), 20000);

  const assets = new Map<string, AlignedAssetSeries>([
    ['069500', makeSyntheticSeries('069500', bars069500)],
    ['122630', makeSyntheticSeries('122630', bars122630)],
    ['114800', makeSyntheticSeries('114800', bars114800)],
    ['252670', makeSyntheticSeries('252670', bars252670)],
    ['229200', makeSyntheticSeries('229200', bars229200)],
    ['133690', makeSyntheticSeries('133690', bars133690)],
  ]);
  const pairMap = new Map<string, string>([
    ['069500', '122630'],
    ['114800', '252670'],
  ]);
  const codes = [...assets.keys()];
  const macro: MacroSeriesMap = {
    SP500: dates.map((date, i) => ({ date, value: 4000 + i * 2 })),
    NASDAQCOM: dates.map((date, i) => ({ date, value: 12000 + i * 8 })),
    VIXCLS: dates.map((date) => ({ date, value: 16.5 })),
    DGS10: dates.map((date) => ({ date, value: 4.1 })),
  };

  const s1 = buildAxis1BiDirectionalBreakoutStrategy('a1', 'Axis 1', assets, codes, {
    k: 0.5,
    regimeSmaPeriod: 60,
    exitSmaPeriod: 20,
    chandelierAtrMult: 3.0,
    maxSlots: 2,
    tierScope: 'A',
    allowLeverageAndInverse: true,
  });
  const s2 = buildAxis2CrossAssetMomentumStrategy('a2', 'Axis 2', assets, codes, pairMap, {
    fastLookback: 20,
    midLookback: 60,
    slowLookback: 120,
    trendSmaPeriod: 60,
    volLookback: 20,
    targetAnnualVolPct: 30,
    topN: 2,
    rebalanceEveryDays: 5,
    rebalanceBandAbs: 0.05,
    useDownsideSortino: true,
    useMacroRegimeGuard: true,
    tierScope: 'A',
    allowLeverageAndInverse: true,
  });
  const s3 = buildAxis3OversoldMeanReversionStrategy('a3', 'Axis 3', assets, codes, pairMap, {
    rsiPeriod: 2,
    rsiEntryMax: 25,
    ibsEntryMax: 0.4,
    rsiExitMin: 65,
    maxHoldDays: 5,
    longTermSmaFilter: 100,
    maxPositions: 2,
    tierScope: 'A',
    allowLeverage: true,
  });
  const s4 = buildAxis4OrthogonalEnsembleStrategy('a4', 'Axis 4', assets, codes, pairMap, {
    momentumSleeveWeight: 0.6,
    breakoutSleeveWeight: 0.25,
    reversionSleeveWeight: 0.15,
    fastMomLookback: 20,
    midTrendLookback: 60,
    targetAnnualVolPct: 30,
    breakoutK: 0.5,
    rsi2EntryMax: 20,
    topNMomentum: 2,
    rebalanceEveryDays: 5,
    tierScope: 'A',
    allowLeverageAndInverse: true,
  });

  for (const strat of [s1, s2, s3, s4]) {
    const res = runPortfolioSimulation({
      calendarDates: dates,
      assetsByCode: assets,
      eligibleCodes: codes,
      macro,
      strategy: strat,
      evalFrom: '20240101',
      evalTo: '20261120',
      costAndTax: {
        initialCapitalWon: 100_000_000,
        feeBps: 2,
        slippageBps: 5,
        adverseEtfTickRounding: true,
        taxMode: 'general_15_4',
      },
    });
    assert.equal(res.cashFloorViolations, 0);
    assert.ok(res.equityCurve.every((pt) => pt.cashWon >= 0 && Number.isFinite(pt.equityWon)));
  }

  // Walk-Forward OOS 및 섭동 테스트 검증용 합성 데이터셋
  const fakeDataset: LoadedFrozenResearchDataset = {
    manifest: {} as LoadedFrozenResearchDataset['manifest'],
    calendarDates: dates,
    macro,
    allAssetsByCode: assets,
    admittedTierACodes: codes,
    admittedTierABCodes: codes,
    admittedTierA1xOnlyCodes: ['069500', '229200', '133690'],
    admittedTierAB1xOnlyCodes: ['069500', '229200', '133690'],
    pair2xByBase1xCode: pairMap,
    warmupAudit: {
      firstEvalDate2024: '20240101',
      index20240102: 440,
      allAdmittedFullyWarmedUpOn20240102: true,
      missingOrTruncatedIndicatorCount: 0,
      rows: [],
    },
  };

  const wf = runExpandingWalkForwardOos({
    familyLabel: 'Synthetic Walk-Forward',
    dataset: fakeDataset,
    eligibleCodes: codes,
    candidates: [
      { paramId: 'p1', paramSummary: 'Axis2', params: 1, strategy: s2 },
      { paramId: 'p2', paramSummary: 'Axis4', params: 2, strategy: s4 },
    ],
    trainFrom: '20220901',
  });
  assert.equal(wf.folds.length, 3);
  assert.ok(wf.folds[0].trainTo < wf.folds[0].oosFrom);
  assert.ok(wf.folds[1].trainTo < wf.folds[1].oosFrom);
  assert.ok(wf.folds[2].trainTo < wf.folds[2].oosFrom);

  const plateau = runPerturbationPlateauTest({
    baseStrategyLabel: 'Synthetic Plateau',
    dataset: fakeDataset,
    eligibleCodes: codes,
    neighborStrategies: [
      { id: 'n1', description: '-10%', strategy: s2 },
      { id: 'n2', description: '+10%', strategy: s4 },
    ],
  });
  assert.equal(plateau.totalPerturbedNeighbors, 2);
});

test('신규 리서치 코어 모듈에 기기 시계 직접 호출(Date.now / new Date) 및 타입·린트 억제 주석이 0건이다', () => {
  const pureCoreFiles = [
    'shared/research/alpha-2024-2026-universe.ts',
    'shared/research/alpha-2024-2026-types.ts',
    'shared/research/alpha-2024-2026-engine.ts',
    'shared/research/alpha-2024-2026-strategies.ts',
    'shared/research/alpha-2024-2026-validation.ts',
  ];
  const allNewFiles = [
    ...pureCoreFiles,
    'scripts/collect-alpha-2024-2026-cache.ts',
    'scripts/run-alpha-2024-2026-research.ts',
  ];

  for (const rel of pureCoreFiles) {
    const src = readFileSync(resolve(process.cwd(), rel), 'utf8');
    // 주석 제거 후 실제 코드에서 Date.now / new Date 호출 0건 검증
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/\bDate\.now\s*\(/.test(stripped), false, `${rel} contains Date.now()`);
    assert.equal(/\bnew\s+Date\s*\(/.test(stripped), false, `${rel} contains new Date()`);
  }

  for (const rel of allNewFiles) {
    const src = readFileSync(resolve(process.cwd(), rel), 'utf8');
    assert.equal(/@ts-ignore|@ts-expect-error|eslint-disable/.test(src), false, `${rel} contains suppression`);
  }
});
