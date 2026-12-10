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
  applyKrxTickCeil,
  applyKrxTickFloor,
  buildPointInTimeMacroSnapshot,
  computeAdverseBuyExecPrice,
  computeAdverseSellExecPrice,
  computeSafeIntegerBuyQty,
  interpolateSpot1x2xWeights,
  krxStockTickStep,
  runPortfolioSimulation,
  type MorningExecutionPlan,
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
  DEFAULT_REALISTIC_COST_CONFIG,
  runExpandingWalkForwardOos,
  runPerturbationPlateauTest,
} from '../shared/research/alpha-2024-2026-validation.ts';
import type {
  AlignedAssetSeries,
  BacktestCostAndTaxConfig,
  MacroSeriesMap,
  ResearchDailyBar,
} from '../shared/research/alpha-2024-2026-types.ts';
import {
  ALPHA_2024_2026_CANDIDATE_SPECS,
  buildDomesticCommonStockSpec,
  classifyKrxEtfByNameRule,
  classifyKrxEtfFromMaster,
  isPensionSavingsEligibleSpot1xEtf,
} from '../shared/research/alpha-2024-2026-universe.ts';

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

test('Stage 3 체결 용량 하드 캡: T-1 60일 중앙값 < 20억 진입 차단 및 1회 주문 <= T-1 20일 중앙값 거래대금의 1.0% 강제', () => {
  const dates: string[] = [];
  const illiquidBars: ResearchDailyBar[] = []; // 60일 중앙값 15억 (< 20억 -> 진입 전면 차단)
  const midLiquidBars: ResearchDailyBar[] = []; // 60일/20일 중앙값 30억 (-> 1회 주문 상한 = 3,000만 원)

  for (let i = 0; i < 65; i++) {
    const d = `202401${String(i + 1).padStart(2, '0')}`;
    dates.push(d);
    illiquidBars.push({
      date: d,
      open: 10000,
      high: 10100,
      low: 9900,
      close: 10000,
      volume: 150000,
      tradingValue: 1_500_000_000, // 15억
    });
    midLiquidBars.push({
      date: d,
      open: 10000,
      high: 10100,
      low: 9900,
      close: 10000,
      volume: 300000,
      tradingValue: 3_000_000_000, // 30억
    });
  }

  const assets = new Map<string, AlignedAssetSeries>([
    ['261240', makeSyntheticSeries('261240', illiquidBars)],
    ['132030', makeSyntheticSeries('132030', midLiquidBars)],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  const target100Pct = (code: string): MultiAssetStrategyDefinition => ({
    id: `cap_${code}`,
    label: '용량 캡 검증',
    axis: 'axis2_momentum',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx) =>
      ctx.dayIndex === 61 ? { openTargetWeights: { [code]: 1.0 } } : { openTargetWeights: null },
  });

  // 1) T-1 60일 중앙값 15억(< 20억) 종목은 신규 매수 체결이 0건이어야 한다
  const resBlocked = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['261240'],
    macro: emptyMacro,
    strategy: target100Pct('261240'),
    evalFrom: dates[61],
    evalTo: dates[64],
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 2,
      slippageBps: 5,
      adverseEtfTickRounding: true,
      taxMode: 'pretax',
      enforceAdvCapacityCap: true,
      maxOrderPctOf20dMedianAdv: 1.0,
      minEntry60dMedianAdvWon: 2_000_000_000,
    },
  });
  assert.equal(resBlocked.trades.length, 0);
  assert.ok(resBlocked.capacityAudit.advCapTrimmedOrBlockedOrderCount >= 1);

  // 2) T-1 20일 중앙값 30억 종목에 1억 원(100%) 주문을 요청해도 1.0%(3,000만 원) 이하로 하드 캡되고 잔여 현금은 보존된다
  const resCapped = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['132030'],
    macro: emptyMacro,
    strategy: target100Pct('132030'),
    evalFrom: dates[61],
    evalTo: dates[64],
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 2,
      slippageBps: 5,
      adverseEtfTickRounding: true,
      taxMode: 'pretax',
      enforceAdvCapacityCap: true,
      maxOrderPctOf20dMedianAdv: 1.0,
      minEntry60dMedianAdvWon: 2_000_000_000,
    },
  });
  const buyFill = resCapped.trades.find((t) => t.side === 'buy');
  assert.ok(buyFill);
  assert.ok(buyFill.grossNotionalWon <= 30_000_000);
  assert.ok(buyFill.exAnte20dAdvParticipationPct <= 1.0 + 1e-9);
  assert.equal(resCapped.capacityAudit.exceeds1PctExAnte20dAdvCount, 0);
});

test('Stage 3 슬리브 상태 오염 격리: 모멘텀 슬리브 보유 종목을 축3 평균회귀 슬리브가 자기 보유로 오인하지 않음', () => {
  // 완만한 단조 상승 시계열 생성 -> RSI(2) = 100 (절대 과매도 아님, 축3 평균회귀는 0%여야 함)
  const dates: string[] = [];
  const barsUp: ResearchDailyBar[] = [];
  for (let i = 0; i < 220; i++) {
    const y = i < 110 ? '2023' : '2024';
    const m = String((Math.floor(i / 20) % 9) + 1).padStart(2, '0');
    const d = String((i % 20) + 1).padStart(2, '0');
    const ymd = `${y}${m}${d}`;
    dates.push(ymd);
    const p = 20000 + i * 50;
    barsUp.push({
      date: ymd,
      open: p,
      high: p + 40,
      low: p - 10,
      close: p + 30,
      volume: 1_000_000,
      tradingValue: 100_000_000_000,
    });
  }

  const assets = new Map<string, AlignedAssetSeries>([
    ['069500', makeSyntheticSeries('069500', barsUp)],
  ]);
  const mrOnly = buildAxis3OversoldMeanReversionStrategy(
    'mr_iso',
    'MR 격리 검증',
    assets,
    ['069500'],
    new Map(),
    {
      rsiPeriod: 2,
      rsiEntryMax: 10,
      ibsEntryMax: 0.2,
      rsiExitMin: 65,
      maxHoldDays: 5,
      longTermSmaFilter: 180,
      maxPositions: 2,
      tierScope: 'A',
      allowLeverage: false,
    },
  );

  const runner = mrOnly.createRunner();
  const fakeHoldingsFromOtherSleeve = new Map([
    [
      '069500',
      {
        code: '069500',
        qty: 1000,
        entryDate: dates[200],
        entryDayIndex: 200,
        holdingTradingDays: 1, // 과거 버그에서는 타 슬리브 보유분(holdingDays < 5)을 보고 축3이 비중을 배정했음!
        avgCostPerShareWon: 30000,
        highestCloseSinceEntry: 30500,
      },
    ],
  ]);

  const plan = runner({
    dayIndex: 210,
    evalDate: dates[210],
    prevDate: dates[209],
    macro: {
      evalDate: dates[210],
      spxLatest: null,
      spxPrev: null,
      spxSma20: null,
      spxRet20Pct: null,
      ndxLatest: null,
      ndxPrev: null,
      ndxRet20Pct: null,
      vixLatest: null,
      vixPrev: null,
      vixSma20: null,
      dgs10Latest: null,
      dgs10Prev: null,
      dgs10SkippedUnpublishedDate: null,
      dgs10Change20PctPt: null,
    },
    holdings: fakeHoldingsFromOtherSleeve,
    history: (code) => {
      const s = assets.get(code);
      return s ? new PointInTimeAssetHistory(s, 210) : null;
    },
    eligibleCodes: ['069500'],
  });

  // 축3 자신이 진입한 적 없으므로 타 슬리브가 069500을 보유 중이어도 축3 목표 비중은 완전히 비어 있어야 한다!
  assert.deepEqual(plan.openTargetWeights, {});
});

test('Stage 3 세금 정밀화: ISA 3년 통산 단 1회 200만 원 비과세 + 일반계좌 금융소득종합과세(26.4%/38.5%) + 국내 개별주 0% 양도세/20bps 증권거래세', () => {
  // 2024, 2025, 2026 매년 정확히 +30,000,000원 세전 차익이 발생하는 3개년 시나리오
  const dates = ['20240102', '20241230', '20250102', '20251230', '20260102', '20261209'];
  // 매년 10,000원에 매수해 13,000원(+30%)에 매도 (원금 1억 고정 재매수 시 첫해 +3,000만 원 차익)
  const bars3Yr: ResearchDailyBar[] = [
    { date: '20240102', open: 10000, high: 10000, low: 10000, close: 10000, volume: 1e7, tradingValue: 1e11 },
    { date: '20241230', open: 13000, high: 13000, low: 13000, close: 13000, volume: 1e7, tradingValue: 1e11 },
    { date: '20250102', open: 10000, high: 10000, low: 10000, close: 10000, volume: 1e7, tradingValue: 1e11 },
    { date: '20251230', open: 13000, high: 13000, low: 13000, close: 13000, volume: 1e7, tradingValue: 1e11 },
    { date: '20260102', open: 10000, high: 10000, low: 10000, close: 10000, volume: 1e7, tradingValue: 1e11 },
    { date: '20261209', open: 13000, high: 13000, low: 13000, close: 13000, volume: 1e7, tradingValue: 1e11 },
  ];

  const stockSpec = buildDomesticCommonStockSpec('005930', '삼성전자', 'KOSPI');
  const stockSeries: AlignedAssetSeries = {
    spec: stockSpec,
    actualName: '삼성전자',
    firstBarDate: '20240102',
    lastBarDate: '20261209',
    median2023TradingValueWon: 1e12,
    mean2023TradingValueWon: 1e12,
    warmupBarsBefore2023: 250,
    warmupBarsBefore2024: 500,
    alignedBars: bars3Yr,
  };

  const assets = new Map<string, AlignedAssetSeries>([
    ['133690', makeSyntheticSeries('133690', bars3Yr)], // 해외 ETF (15.4% 배당소득 + 종합과세 대상)
    ['005930', stockSeries], // 국내 상장 개별 보통주 (양도세·종합과세 0%, 매도 증권거래세 20bps)
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  const makeYearlyTrade = (code: string): MultiAssetStrategyDefinition => ({
    id: `tax3y_${code}`,
    label: '3개년 세금 검증',
    axis: 'expB_stock_hybrid',
    tierScope: 'STOCK_HYBRID',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx) => {
      if (ctx.evalDate.endsWith('0102')) return { openTargetWeights: { [code]: 1.0 } };
      return { openTargetWeights: {} };
    },
  });

  // 1) 2024 단일 연도(+3,000만 원 차익)에서 일반계좌 15.4% vs 종합과세 26.4% vs 38.5% 정확성 검증
  const run1Yr = (code: string, taxMode: BacktestCostAndTaxConfig['taxMode']) =>
    runPortfolioSimulation({
      calendarDates: dates,
      assetsByCode: assets,
      eligibleCodes: [code],
      macro: emptyMacro,
      strategy: makeYearlyTrade(code),
      evalFrom: '20240102',
      evalTo: '20241230',
      costAndTax: {
        initialCapitalWon: 100_000_000,
        feeBps: 0,
        slippageBps: 0,
        adverseEtfTickRounding: false,
        taxMode,
        enforceAdvCapacityCap: false,
      },
    });

  const g15 = run1Yr('133690', 'general_15_4');
  const g26 = run1Yr('133690', 'general_comp_26_4');
  const g38 = run1Yr('133690', 'general_comp_38_5');
  // 3,000만 * 15.4% = 4,620,000원
  assert.equal(g15.totalTaxWon, 4_620_000);
  // + (3,000만 - 2,000만) * (26.4% - 15.4% = 11.0%) = 4,620,000 + 1,100,000 = 5,720,000원
  assert.equal(g26.totalTaxWon, 5_720_000);
  // + (3,000만 - 2,000만) * (38.5% - 15.4% = 23.1%) = 4,620,000 + 2,310,000 = 6,930,000원
  assert.equal(g38.totalTaxWon, 6_930_000);

  // 2) 국내 상장 보통주(005930)는 최고 한계세율 38.5% 종합과세 계좌에서도 소득세·종합과세가 0원이고, 매도 증권거래세(20bps)만 부과!
  const stockComp38 = run1Yr('005930', 'general_comp_38_5');
  assert.equal(stockComp38.totalTaxWon, 0);
  assert.equal(stockComp38.annualTaxableDividendIncomeWon['2024'] ?? 0, 0);
  // 매도 대금 130,000,000원 * 20 bps (0.0020) = 260,000원 증권거래세 차감 확인
  assert.equal(stockComp38.totalSellTransactionTaxWon, 260_000);
  assert.equal(stockComp38.finalEquityWon, 130_000_000 - 260_000);

  // 3) ISA 3년 연속 운용 시 200만 원 비과세 한도가 매년 중복 차감되지 않고 3년 통산 단 1회만 적용되는지 검증
  const isa3Yr = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['133690'],
    macro: emptyMacro,
    strategy: makeYearlyTrade('133690'),
    evalFrom: '20240102',
    evalTo: '20261209',
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 0,
      slippageBps: 0,
      adverseEtfTickRounding: false,
      taxMode: 'isa_9_9',
      isaLifetimeExemptionWon: 2_000_000,
      enforceAdvCapacityCap: false,
    },
  });
  // 총 세전 누적 과세이익 = (최종 세후자산 + 총세금) - 초기자본
  const totalRealizedGain3Yr = isa3Yr.finalEquityWon + isa3Yr.totalTaxWon - 100_000_000;
  // 단 1회 200만 원 공제 시 정확한 세금 = round((총이익 - 2,000,000) * 0.099) (±2원 이내 반올림 일치, 만약 매년 200만씩 총 600만 공제했다면 ~39.6만 원 차이가 남!)
  const expectedOneTimeExemptionTax = Math.round((totalRealizedGain3Yr - 2_000_000) * 0.099);
  assert.ok(
    Math.abs(isa3Yr.totalTaxWon - expectedOneTimeExemptionTax) <= 5,
    `expected ~${expectedOneTimeExemptionTax}, got ${isa3Yr.totalTaxWon}`,
  );
});

test('Stage 3 KRX 보통주 가격대별 호가 단위, KRX 마스터 ETF 자동 분류기 및 1일 신호 지연(T-2 -> T 시가) 검증', () => {
  // KRX 통합 주식 호가표 검증
  assert.equal(krxStockTickStep(1500), 1);
  assert.equal(krxStockTickStep(3500), 5);
  assert.equal(krxStockTickStep(15000), 10);
  assert.equal(krxStockTickStep(42000), 50);
  assert.equal(krxStockTickStep(85000), 100);
  assert.equal(krxStockTickStep(250000), 500);
  assert.equal(krxStockTickStep(750000), 1000);
  assert.equal(applyKrxTickCeil(85010, 'stock'), 85100);
  assert.equal(applyKrxTickFloor(85090, 'stock'), 85000);

  // KRX 마스터 ETF 결정론적 과세·클러스터 자동 분류 검증
  const samsungGroup = classifyKrxEtfFromMaster('102780', 'KODEX 삼성그룹');
  assert.equal(samsungGroup.taxCategory, 'kr_equity_exempt');
  assert.equal(samsungGroup.duplicateBenchmarkGroup, 'SECTOR_KR_SAMSUNG_GROUP');

  const nikkei = classifyKrxEtfFromMaster('241180', 'TIGER 일본니케이225');
  assert.equal(nikkei.taxCategory, 'dividend_income_15_4');
  assert.equal(nikkei.duplicateBenchmarkGroup, 'COUNTRY_JAPAN_1X');

  const kofr = classifyKrxEtfFromMaster('423160', 'KODEX KOFR금리액티브(합성)');
  assert.equal(kofr.role, 'cash_parking_1x');
  assert.equal(kofr.taxCategory, 'dividend_income_15_4');

  // 1일 신호 지연(signalLagDays = 1) 시 평가일 t=2에서 t-1(idx=1) 참조 시도가 LookAheadViolationError로 차단되는지 확인
  const dates = ['20240102', '20240103', '20240104'];
  const bars: ResearchDailyBar[] = dates.map((d, i) => ({
    date: d,
    open: 10000 + i * 100,
    high: 10100 + i * 100,
    low: 9900 + i * 100,
    close: 10050 + i * 100,
    volume: 100000,
    tradingValue: 5e10,
  }));
  const assets = new Map<string, AlignedAssetSeries>([
    ['069500', makeSyntheticSeries('069500', bars)],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  let observedEndExclusiveAtDay2 = -1;
  const lagProbeStrategy: MultiAssetStrategyDefinition = {
    id: 'lag_probe',
    label: '1일 지연 검증',
    axis: 'axis2_momentum',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx) => {
      const h = ctx.history('069500')!;
      observedEndExclusiveAtDay2 = h.endExclusive;
      // signalLagDays=1 이면 t=2 평가일 아침에 endExclusive=1(즉 T-2인 idx=0만 열람 가능, idx=1 접근 시 예외!)
      assert.throws(() => h.barAt(1), LookAheadViolationError);
      return { openTargetWeights: null };
    },
  };

  runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['069500'],
    macro: emptyMacro,
    strategy: lagProbeStrategy,
    evalFrom: '20240104',
    evalTo: '20240104',
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 2,
      slippageBps: 5,
      adverseEtfTickRounding: true,
      taxMode: 'pretax',
      signalLagDays: 1,
    },
  });
  assert.equal(observedEndExclusiveAtDay2, 1);
});

test('Stage 3 흡수합병·상장폐지 종목(lastBarDate < evalDate) 중도 소멸 시 마찰·증권거래세 차감 현금 정산 무결성', () => {
  const dates = ['20231214', '20231215', '20240112', '20240115'];
  const mergedSpec = buildDomesticCommonStockSpec('091990', '셀트리온헬스케어', 'MERGED_EX_2022');
  const mergedSeries: AlignedAssetSeries = {
    spec: mergedSpec,
    actualName: '셀트리온헬스케어',
    firstBarDate: '20231214',
    lastBarDate: '20231215', // 2023-12-15 이후 합병 거래정지 및 2024-01-12 상장폐지 시뮬레이션
    delistedOrMergedBeforeEnd: true,
    median2023TradingValueWon: 50_000_000_000,
    mean2023TradingValueWon: 50_000_000_000,
    warmupBarsBefore2023: 250,
    warmupBarsBefore2024: 490,
    alignedBars: [
      { date: '20231214', open: 70000, high: 72000, low: 69500, close: 71000, volume: 500000, tradingValue: 35_000_000_000 },
      { date: '20231215', open: 71000, high: 75000, low: 70500, close: 74000, volume: 800000, tradingValue: 58_000_000_000 },
      null,
      null,
    ],
  };

  const assets = new Map<string, AlignedAssetSeries>([['091990', mergedSeries]]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };
  const holdMerged: MultiAssetStrategyDefinition = {
    id: 'hold_merged',
    label: '합병 정산 검증',
    axis: 'expB_stock_hybrid',
    tierScope: 'STOCK_HYBRID',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx) =>
      ctx.evalDate === '20231214' ? { openTargetWeights: { '091990': 1.0 } } : { openTargetWeights: null },
  };

  const sim = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['091990'],
    macro: emptyMacro,
    strategy: holdMerged,
    evalFrom: '20231214',
    evalTo: '20240115',
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 2,
      slippageBps: 5,
      adverseEtfTickRounding: true,
      taxMode: 'general_comp_38_5',
      enforceAdvCapacityCap: false,
    },
  });

  const settleTrade = sim.trades.find((t) => t.settlementReason === 'delisting_merger_settlement');
  assert.ok(settleTrade, '상장폐지일 도달 시 자동 현금 정산 체결이 기록되어야 함');
  assert.equal(settleTrade.sleeveId, undefined, 'settlementReason이 sleeveId 필드를 오염시키지 않아야 함');
  assert.equal(settleTrade.date, '20240112');
  assert.ok(settleTrade.sellTransactionTaxWon > 0);
  assert.equal(sim.cashFloorViolations, 0);
  // 최종 시점에 미청산 유령 포지션 0건 (marketValueWon === 0)
  assert.equal(sim.equityCurve.at(-1)?.marketValueWon, 0);
});

test('Stage 5 동일일 이중 매도 및 중복 주문 1.0% ADV 우회 원천 차단 + (date, code) 일간 합산 용량 감사 검증', () => {
  // 0~60일(61봉): 거래대금 100억(1% ADV = 1억 원) -> 61일 아침 9,000만 원 매수 성공
  // 62~82일(21봉): 거래대금이 30억 원으로 축소(20일 중앙값 ADV = 30억 -> 일간 1.0% 한도 = 3,000만 원)
  // 83일: explicitExitAtOpenCodes + openTargetWeights:{} 동시 전량 청산 요청, 84일에도 openTargetWeights:{} 리밸런싱 재요청!
  // 과거 버그에서는 pendingFullExitCodes와 openTargetWeights 매도 루프가 같은 날 중복 실행되어 하루 6,000만 원(2.0% ADV) 체결되었으나,
  // 수리 후에는 매 거래일 (date, code) 합산 체결액이 정확히 <= 3,000만 원(<= 1.0% ADV)으로 강제되고 잔량이 83 -> 84 -> 85일 3거래일에 걸쳐 순차 청산되어야 한다.
  const dates: string[] = [];
  const bars: ResearchDailyBar[] = [];
  for (let i = 0; i < 87; i++) {
    const month = String(Math.floor(i / 25) + 1).padStart(2, '0');
    const day = String((i % 25) + 1).padStart(2, '0');
    const d = `2024${month}${day}`;
    dates.push(d);
    const tv = i <= 61 ? 10_000_000_000 : 3_000_000_000;
    bars.push({
      date: d,
      open: 10000,
      high: 10200,
      low: 9900,
      close: 10000,
      volume: Math.floor(tv / 10000),
      tradingValue: tv,
    });
  }

  const assets = new Map<string, AlignedAssetSeries>([
    ['069500', makeSyntheticSeries('069500', bars)],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  const doubleSellProbe: MultiAssetStrategyDefinition = {
    id: 'double_sell_adv_probe',
    label: '동일일 이중 매도 차단 검증',
    axis: 'axis2_momentum',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx): MorningExecutionPlan => {
      if (ctx.dayIndex === 61) {
        return { openTargetWeights: { '069500': 0.9 } };
      }
      if (ctx.dayIndex === 83 || ctx.dayIndex === 84) {
        // pendingFullExitCodes 잔량 이월 상태에서 리밸런싱 전량 매도(openTargetWeights: {})와 명시적 시가 청산이 동시에 겹치는 최악 조건
        return {
          openTargetWeights: {},
          explicitExitAtOpenCodes: ['069500'],
        };
      }
      return { openTargetWeights: null };
    },
  };

  const simCapped = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['069500'],
    macro: emptyMacro,
    strategy: doubleSellProbe,
    evalFrom: dates[61],
    evalTo: dates[86],
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 0,
      slippageBps: 0,
      adverseEtfTickRounding: false,
      taxMode: 'pretax',
      enforceAdvCapacityCap: true,
      maxOrderPctOf20dMedianAdv: 1.0,
      minEntry60dMedianAdvWon: 2_000_000_000,
    },
    liquidateAtEnd: false,
  });

  const sells = simCapped.trades.filter((t) => t.side === 'sell');
  assert.equal(sells.length, 3, '9,000만 원 포지션이 하루 3,000만 원씩 3거래일(83, 84, 85일)에 걸쳐 분할 청산되어야 함');
  for (const s of sells) {
    assert.ok(s.grossNotionalWon <= 30_000_000, `매도 체결액 초과: ${s.date} ${s.grossNotionalWon}`);
  }
  assert.equal(simCapped.capacityAudit.exceeds1PctExAnte20dAdvCount, 0);
  assert.ok(simCapped.capacityAudit.maxExAnte20dAdvPct <= 1.0 + 1e-9);
  assert.equal(simCapped.equityCurve.at(-1)?.marketValueWon, 0, '85일차에 잔량 0원 완전 청산');

  // 추가로 시가 매수(0.6% ADV) + 장중 돌파 매수(0.6% ADV 요청)가 동일일·동일종목에 발생했을 때:
  // 1) enforceAdvCapacityCap=true 이면 장중 체결이 잔여 0.4% ADV로 차감 캡되어 일간 합산 <= 1.0% ADV(위반 0건)이고,
  // 2) enforceAdvCapacityCap=false 이면 개별 체결은 각 0.6%(<=1%)라도 buildCapacityAudit이 (date, code) 일간 합산 1.2% 위반(1건)을 정확히 적발해야 한다!
  const sameDaySplitBuys: MultiAssetStrategyDefinition = {
    id: 'same_day_split_buys',
    label: '동일일 시가+장중 분할 매수 합산 검증',
    axis: 'axis1_breakout',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx) => {
      if (ctx.dayIndex === 83) {
        // 20d ADV = 30억 (1% = 3,000만). 시가 1,800만(0.6%) + 남은 현금 중 장중 슬롯 1,800만(~0.6%) 요청
        return {
          openTargetWeights: { '069500': 0.18 },
          intradayBreakoutSlots: [
            { code: '069500', k: 0.2, slotCashFraction: 0.22 },
          ],
        };
      }
      return { openTargetWeights: null };
    },
  };

  const splitCapped = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['069500'],
    macro: emptyMacro,
    strategy: sameDaySplitBuys,
    evalFrom: dates[83],
    evalTo: dates[85],
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 0,
      slippageBps: 0,
      adverseEtfTickRounding: false,
      taxMode: 'pretax',
      enforceAdvCapacityCap: true,
      maxOrderPctOf20dMedianAdv: 1.0,
      minEntry60dMedianAdvWon: 2_000_000_000,
    },
    liquidateAtEnd: false,
  });
  const day83CappedSum = splitCapped.trades
    .filter((t) => t.date === dates[83] && t.code === '069500')
    .reduce((acc, t) => acc + t.grossNotionalWon, 0);
  assert.ok(day83CappedSum <= 30_000_000);
  assert.equal(splitCapped.capacityAudit.exceeds1PctExAnte20dAdvCount, 0);

  const splitUncapped = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['069500'],
    macro: emptyMacro,
    strategy: sameDaySplitBuys,
    evalFrom: dates[83],
    evalTo: dates[85],
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 0,
      slippageBps: 0,
      adverseEtfTickRounding: false,
      taxMode: 'pretax',
      enforceAdvCapacityCap: false,
    },
    liquidateAtEnd: false,
  });
  assert.equal(
    splitUncapped.capacityAudit.exceeds1PctExAnte20dAdvCount,
    1,
    '개별 체결이 각 0.6% ADV라도 동일일·동일종목 합산 1.2% ADV 초과를 buildCapacityAudit이 적발해야 함',
  );
});

test('Stage 5 ETF 클러스터 키 9쌍 표준 통일 및 292560 일본엔선물 통화 클러스터(FX_JPY_1X) 분리 검증', () => {
  // 1) 미국 반도체: 381180 (Stage 1) === 390390 (마스터 자동)
  assert.equal(
    classifyKrxEtfFromMaster('381180', 'TIGER 미국필라델피아반도체나스닥').duplicateBenchmarkGroup,
    'SECTOR_US_SEMI',
  );
  assert.equal(
    classifyKrxEtfFromMaster('390390', 'KODEX 미국반도체').duplicateBenchmarkGroup,
    'SECTOR_US_SEMI',
  );

  // 2) 국내 국고채 10년: 148070 === 365780
  assert.equal(
    classifyKrxEtfFromMaster('148070', 'KIWOOM 국고채10년').duplicateBenchmarkGroup,
    'KR_BOND10Y_1X',
  );
  assert.equal(
    classifyKrxEtfFromMaster('365780', 'ACE 국고채10년').duplicateBenchmarkGroup,
    'KR_BOND10Y_1X',
  );

  // 3) 미국채 10년: 305080 === 마스터 자동 미국채10년
  assert.equal(
    classifyKrxEtfFromMaster('305080', 'TIGER 미국채10년선물').duplicateBenchmarkGroup,
    'US_BOND10Y_1X',
  );
  assert.equal(
    classifyKrxEtfFromMaster('308620', 'KODEX 미국채10년선물').duplicateBenchmarkGroup,
    'US_BOND10Y_1X',
  );

  // 4) 국내 고배당: 161510 === 279530
  assert.equal(
    classifyKrxEtfFromMaster('161510', 'PLUS 고배당주').duplicateBenchmarkGroup,
    'SECTOR_KR_DIVIDEND',
  );
  assert.equal(
    classifyKrxEtfFromMaster('279530', 'KODEX 고배당주').duplicateBenchmarkGroup,
    'SECTOR_KR_DIVIDEND',
  );

  // 5) 국내 반도체/IT: 266370 (KODEX IT) === 091160 (KODEX 반도체) === 139260 (TIGER 200 IT)
  assert.equal(
    classifyKrxEtfFromMaster('266370', 'KODEX IT').duplicateBenchmarkGroup,
    'SECTOR_KR_SEMI',
  );
  assert.equal(
    classifyKrxEtfFromMaster('091160', 'KODEX 반도체').duplicateBenchmarkGroup,
    'SECTOR_KR_SEMI',
  );
  assert.equal(
    classifyKrxEtfFromMaster('139260', 'TIGER 200 IT').duplicateBenchmarkGroup,
    'SECTOR_KR_SEMI',
  );

  // 6) 국내 중공업/조선: 139230 === 마스터 조선/중공업
  assert.equal(
    classifyKrxEtfFromMaster('139230', 'TIGER 200 중공업').duplicateBenchmarkGroup,
    'SECTOR_KR_HEAVY_SHIP',
  );
  assert.equal(
    classifyKrxEtfFromMaster('300640', 'HANARO Fn조선해운').duplicateBenchmarkGroup,
    'SECTOR_KR_HEAVY_SHIP',
  );

  // 7) 국내 건설: 117700 === 마스터 건설
  assert.equal(
    classifyKrxEtfFromMaster('117700', 'KODEX 건설').duplicateBenchmarkGroup,
    'SECTOR_KR_CONSTRUCT',
  );
  assert.equal(
    classifyKrxEtfFromMaster('139220', 'TIGER 200 건설').duplicateBenchmarkGroup,
    'SECTOR_KR_CONSTRUCT',
  );

  // 8) 국내 금현물(환노출): 411060 === 마스터 금현물
  assert.equal(
    classifyKrxEtfFromMaster('411060', 'ACE KRX금현물').duplicateBenchmarkGroup,
    'GOLD_SPOT_UNHEDGED_1X',
  );
  assert.equal(
    classifyKrxEtfFromMaster('473640', 'TIGER KRX금현물').duplicateBenchmarkGroup,
    'GOLD_SPOT_UNHEDGED_1X',
  );

  // 9) 국내 미디어/콘텐츠: 266360 === 228810 (TIGER 미디어컨텐츠)
  assert.equal(
    classifyKrxEtfFromMaster('266360', 'KODEX K콘텐츠').duplicateBenchmarkGroup,
    'SECTOR_KR_MEDIA',
  );
  assert.equal(
    classifyKrxEtfFromMaster('228810', 'TIGER 미디어컨텐츠').duplicateBenchmarkGroup,
    'SECTOR_KR_MEDIA',
  );

  // 10) 292560 TIGER 일본엔선물: COUNTRY_JAPAN_1X(일본 주식)와 분리되어 FX_JPY_1X로 분류
  const jpyFut = classifyKrxEtfFromMaster('292560', 'TIGER 일본엔선물');
  const jpnEq = classifyKrxEtfFromMaster('241180', 'TIGER 일본니케이225');
  assert.equal(jpyFut.duplicateBenchmarkGroup, 'FX_JPY_1X');
  assert.equal(jpyFut.taxCategory, 'dividend_income_15_4');
  assert.notEqual(jpyFut.duplicateBenchmarkGroup, jpnEq.duplicateBenchmarkGroup);
});

test('Stage 5 Walk-Forward OOS 연초 리밸런싱 시계 리셋 착시 제거: 동일 후보 선택 시 단일 연속 운용과 0.0000 bp 일치', () => {
  // 2023(14봉, 10의 배수 아님) + 2024(14봉) + 2025(13봉) + 2026(14봉) 합성 달력에서
  // 격주(10거래일) 리밸런싱 전략이 3개 Fold 모두 선택될 때,
  // runExpandingWalkForwardOos의 연속 OOS 결과가 runPortfolioSimulation('20240101'..'20261209') 단일 연속 실행과 완벽히 일치해야 한다.
  const makeYearDates = (year: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${year}01${String(i + 2).padStart(2, '0')}`);
  const dates = [
    ...makeYearDates('2023', 14),
    ...makeYearDates('2024', 14),
    ...makeYearDates('2025', 13),
    ...makeYearDates('2026', 14),
  ];

  // 홀수·짝수 일자에 수익률이 크게 교차하는 시계열을 구성해 연초 stepCounter 리셋 시 수익률이 달라지도록 설계
  const bars: ResearchDailyBar[] = [];
  let price = 10000;
  for (let i = 0; i < dates.length; i++) {
    const swing = i % 10 < 5 ? 1.015 : 0.988;
    const nextPrice = Math.max(1000, Math.round(price * swing));
    bars.push({
      date: dates[i],
      open: price,
      high: Math.max(price, nextPrice) + 50,
      low: Math.min(price, nextPrice) - 50,
      close: nextPrice,
      volume: 1_000_000,
      tradingValue: 50_000_000_000,
    });
    price = nextPrice;
  }

  const assets = new Map<string, AlignedAssetSeries>([
    ['069500', makeSyntheticSeries('069500', bars)],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  const biweeklyToggleStrategy: MultiAssetStrategyDefinition = {
    id: 'biweekly_10d_toggle',
    label: '10일 주기 토글',
    axis: 'expB_stock_hybrid',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => {
      let step = 0;
      let on = false;
      return (): MorningExecutionPlan => {
        const isReb = step % 10 === 0;
        step += 1;
        if (!isReb) return { openTargetWeights: null };
        on = !on;
        const weights: Record<string, number> = on ? { '069500': 1.0 } : {};
        return { openTargetWeights: weights };
      };
    },
  };

  const wf = runExpandingWalkForwardOos({
    familyLabel: 'Biweekly No-Reset Verification',
    dataset: { calendarDates: dates, allAssetsByCode: assets, macro: emptyMacro },
    eligibleCodes: ['069500'],
    candidates: [
      {
        paramId: 'biweekly10',
        paramSummary: 'reb=10d',
        params: 10,
        strategy: biweeklyToggleStrategy,
      },
    ],
    trainFrom: '20230102',
  });

  const directContinuous = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['069500'],
    macro: emptyMacro,
    strategy: biweeklyToggleStrategy,
    evalFrom: '20240101',
    evalTo: '20261209',
    costAndTax: DEFAULT_REALISTIC_COST_CONFIG,
  });

  assert.ok(Math.abs(wf.stitchedOosCagrPct - directContinuous.cagrPct) < 1e-9);
  assert.ok(
    Math.abs(wf.stitchedOos2024Pct - (directContinuous.annualMetrics['2024']?.returnPct ?? 0)) < 1e-9,
  );
  assert.ok(
    Math.abs(wf.stitchedOos2025Pct - (directContinuous.annualMetrics['2025']?.returnPct ?? 0)) < 1e-9,
  );
  assert.ok(
    Math.abs(wf.stitchedOos2026Pct - (directContinuous.annualMetrics['2026']?.returnPct ?? 0)) < 1e-9,
  );
});

test('Stage 8 (a1 & a5): buildCapacityAudit worstFill 자발적 체결 기준 통일 및 settlementReason-sleeveId 완전 격리 검증', () => {
  // 0~60일: 거래대금 100억 (1% ADV = 1억). 61일 아침 8,000만 원 매수 (0.8% ADV <= 1.0%)
  // 62~82일: 거래대금 10억 원으로 급감 (20일 중앙값 ADV = 10억 -> 1% ADV = 1,000만 원)
  // 83일: 마지막 봉에서 liquidateAtEnd=true 로 close_terminal 8,000만 원(8.0% ADV) 강제 정산 발생!
  // a1 수리 후: 자발적 체결 위반 건수 === 0건일 때 worstFill.exAnte20dAdvParticipationPct 역시 자발적 체결(<= 1.0%)만 표시하고,
  //            close_terminal 8.0%는 maxTerminalExAnte20dAdvPct / terminalExAnte20dAdvParticipationPct로 분리 기록되어야 한다.
  const dates: string[] = [];
  const bars: ResearchDailyBar[] = [];
  for (let i = 0; i < 84; i++) {
    const month = String(Math.floor(i / 25) + 1).padStart(2, '0');
    const day = String((i % 25) + 1).padStart(2, '0');
    const d = `2024${month}${day}`;
    dates.push(d);
    const tv = i <= 61 ? 10_000_000_000 : 1_000_000_000;
    bars.push({
      date: d,
      open: 10000,
      high: 10100,
      low: 9900,
      close: 10000,
      volume: Math.floor(tv / 10000),
      tradingValue: tv,
    });
  }

  const assets = new Map<string, AlignedAssetSeries>([
    ['069500', makeSyntheticSeries('069500', bars)],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  const buyAndHoldTerminal: MultiAssetStrategyDefinition = {
    id: 'buy_once_terminal_settle',
    label: '자발적 매수 후 만기 정산',
    axis: 'axis2_momentum',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx) =>
      ctx.dayIndex === 61 ? { openTargetWeights: { '069500': 0.8 } } : { openTargetWeights: null },
  };

  const sim = runPortfolioSimulation({
    calendarDates: dates,
    assetsByCode: assets,
    eligibleCodes: ['069500'],
    macro: emptyMacro,
    strategy: buyAndHoldTerminal,
    evalFrom: dates[61],
    evalTo: dates[83],
    costAndTax: {
      initialCapitalWon: 100_000_000,
      feeBps: 0,
      slippageBps: 0,
      adverseEtfTickRounding: false,
      taxMode: 'pretax',
      enforceAdvCapacityCap: true,
      maxOrderPctOf20dMedianAdv: 1.0,
      minEntry60dMedianAdvWon: 1_000_000_000,
    },
    liquidateAtEnd: true,
  });

  assert.equal(sim.capacityAudit.exceeds1PctExAnte20dAdvCount, 0);
  assert.ok(sim.capacityAudit.maxExAnte20dAdvPct <= 1.0 + 1e-9);
  assert.ok(
    (sim.capacityAudit.worstFill?.exAnte20dAdvParticipationPct ?? 0) <= 1.0 + 1e-9,
    `worstFill 자발적 체결 비율이 1.0% 이하로 일치해야 함: ${sim.capacityAudit.worstFill?.exAnte20dAdvParticipationPct}`,
  );
  assert.ok(
    (sim.capacityAudit.maxTerminalExAnte20dAdvPct ?? 0) > 5.0,
    `만기 close_terminal 정산 비율은 maxTerminalExAnte20dAdvPct에 분리 집계되어야 함: ${sim.capacityAudit.maxTerminalExAnte20dAdvPct}`,
  );

  const terminalSell = sim.trades.find((t) => t.executionTiming === 'close_terminal');
  assert.ok(terminalSell);
  assert.equal(terminalSell.settlementReason, 'eval_end_liquidation');
  assert.equal(terminalSell.sleeveId, undefined);
});

test('Stage 8 (a3 & a4): Walk-Forward OOS 폴드별 진입 유동성 게이트 미래참조 차단, 비활성 러너 보유 상태 격리, oosRoundTripCount 연속 기준 통일 검증', () => {
  // 2022 워밍업 65봉 + 2023(10봉) + 2024(10봉) + 2025(10봉) + 2026(10봉)
  // 자산 A('069500'): 거래대금 200억(>=100억 통과), 2023 상승(+3%/일), 2024 보합, 2025 하락(-2%/일)
  // 자산 B('229200'): 거래대금 50억(100억 게이트 탈락 / 20억 게이트 통과!), 2023 보합, 2024 보합, 2025 급등(+4%/일), 2026 상승(+1%/일)
  // 후보 1 (strict100B): minEntry60dMedianAdvWonOverride = 100억 -> 2023 Train에서 자산 A 상승으로 Fold 1(2024 OOS) 선택됨!
  //   만약 후보 1이 자체 필터 없이 '229200' 매수를 요청하더라도, Fold 1의 엔진 진입 게이트(100억)가 2024년에 50억 자산 '229200' 진입을 차단해야 한다!
  //   (과거 Math.min(100억, 20억) = 20억 버그에서는 미래 Fold 3의 20억 게이트가 2024년에 소급 적용되어 '229200'이 매수되었음!)
  // 후보 2 (loose20B): minEntry60dMedianAdvWonOverride = 20억 -> 2025 자산 B 급등 덕분에 Fold 3(2026 OOS)에서 선택되고 2026년에는 '229200' 진입이 허용됨!
  const makeSeqDates = (year: string, count: number) =>
    Array.from({ length: count }, (_, i) => {
      const m = String(Math.floor(i / 25) + 1).padStart(2, '0');
      const d = String((i % 25) + 1).padStart(2, '0');
      return `${year}${m}${d}`;
    });
  const dates = [
    ...makeSeqDates('2022', 65),
    ...makeSeqDates('2023', 10),
    ...makeSeqDates('2024', 10),
    ...makeSeqDates('2025', 10),
    ...makeSeqDates('2026', 10),
  ];

  const barsA: ResearchDailyBar[] = [];
  const barsB: ResearchDailyBar[] = [];
  let pA = 10000;
  let pB = 10000;
  for (const d of dates) {
    if (d.startsWith('2023')) {
      pA = Math.round(pA * 1.025);
    } else if (d.startsWith('2025')) {
      pA = Math.round(pA * 0.985);
      pB = Math.round(pB * 1.04);
    } else if (d.startsWith('2026')) {
      pB = Math.round(pB * 1.015);
    }
    barsA.push({
      date: d,
      open: pA,
      high: pA + 50,
      low: pA - 50,
      close: pA,
      volume: 2_000_000,
      tradingValue: 20_000_000_000, // 200억
    });
    barsB.push({
      date: d,
      open: pB,
      high: pB + 50,
      low: pB - 50,
      close: pB,
      volume: 500_000,
      tradingValue: 5_000_000_000, // 50억 (< 100억, >= 20억)
    });
  }

  const assets = new Map<string, AlignedAssetSeries>([
    ['069500', makeSyntheticSeries('069500', barsA)],
    ['229200', makeSyntheticSeries('229200', barsB)],
  ]);
  const emptyMacro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };

  const inactiveSawHoldingsSizes: number[] = [];

  const candStrict100B: MultiAssetStrategyDefinition = {
    id: 'cand_strict_100b',
    label: 'Fold 1 승자 (100억 게이트)',
    axis: 'expA_etf_master',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx): MorningExecutionPlan => {
      if (ctx.evalDate.startsWith('2026')) {
        // 2026년에는 비활성 러너이므로 격리된 빈 holdings만 보아야 함 (a4 검증)
        inactiveSawHoldingsSizes.push(ctx.holdings.size);
      }
      // 2023에는 069500 보유로 승리, 2024에는 50억짜리 229200 진입을 시도(엔진의 Fold 1 100억 게이트가 막아야 함!)
      if (ctx.evalDate.startsWith('2023')) {
        return { openTargetWeights: { '069500': 0.9 } };
      }
      return { openTargetWeights: { '229200': 0.9 } };
    },
  };

  const candLoose20B: MultiAssetStrategyDefinition = {
    id: 'cand_loose_20b',
    label: 'Fold 3 승자 (20억 게이트)',
    axis: 'expA_etf_master',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => (ctx): MorningExecutionPlan => {
      if (ctx.evalDate.startsWith('2023')) {
        return { openTargetWeights: {} };
      }
      return { openTargetWeights: { '229200': 0.9 } };
    },
  };

  const wf = runExpandingWalkForwardOos({
    familyLabel: 'Per-Fold ADV Gate & Holdings Isolation Probe',
    dataset: { calendarDates: dates, allAssetsByCode: assets, macro: emptyMacro },
    eligibleCodes: ['069500', '229200'],
    candidates: [
      {
        paramId: 'strict100B',
        paramSummary: 'adv>=100억',
        params: 100,
        strategy: candStrict100B,
        minEntry60dMedianAdvWonOverride: 10_000_000_000,
      },
      {
        paramId: 'loose20B',
        paramSummary: 'adv>=20억',
        params: 20,
        strategy: candLoose20B,
        minEntry60dMedianAdvWonOverride: 2_000_000_000,
      },
    ],
    trainFrom: '20230101',
    costAndTax: {
      ...DEFAULT_REALISTIC_COST_CONFIG,
      enforceAdvCapacityCap: true,
    },
  });

  assert.equal(wf.folds[0].selectedParamId, 'strict100B');
  assert.equal(wf.folds[2].selectedParamId, 'loose20B');
  // Fold 1(2024)에서는 100억 게이트가 적용되어 50억 자산 229200 진입이 100% 차단되었으므로 2024 수익률 === 0%
  assert.equal(wf.stitchedOos2024Pct, 0);
  // Fold 3(2026)에서는 20억 게이트가 적용되어 50억 자산 229200 진입이 성공하고 양(+)의 수익률 기록
  assert.ok(wf.stitchedOos2026Pct > 5, `2026 OOS에서는 20억 게이트로 진입 성공해야 함: ${wf.stitchedOos2026Pct}`);
  // Fold 3(2026) 동안 비활성 러너(strict100B)가 관측한 ctx.holdings 크기는 모두 0이어야 함 (a4 격리 불변식)
  assert.ok(inactiveSawHoldingsSizes.length > 0);
  assert.ok(
    inactiveSawHoldingsSizes.every((sz) => sz === 0),
    `비활성 폴드 러너에 활성 포지션이 노출되지 않아야 함: ${JSON.stringify(inactiveSawHoldingsSizes)}`,
  );
  // oosRoundTripCount가 연속 OOS 기준으로 집계됨 (2024년에 진입 0건이므로 roundTripCount === 0)
  assert.equal(wf.folds[0].oosRoundTripCount, 0);
});

test('Stage 8 (a5 & B4-c): Stage 1 후보 50종 전수 ↔ 마스터 이름 분류기(classifyKrxEtfByNameRule) 50/50 완벽 일치 및 연금저축 실물 적격 1x 필터 검증', () => {
  assert.equal(ALPHA_2024_2026_CANDIDATE_SPECS.length, 50);
  const mismatches: string[] = [];
  for (const spec of ALPHA_2024_2026_CANDIDATE_SPECS) {
    // 코드 사전 조회 없이 순수 종목명 규칙(classifyKrxEtfByNameRule)으로 분류했을 때도 50종 전원의 클러스터·세제·배율이 일치해야 함
    const byRule = classifyKrxEtfByNameRule('999999', spec.expectedName);
    if (
      byRule.duplicateBenchmarkGroup !== spec.duplicateBenchmarkGroup ||
      byRule.taxCategory !== spec.taxCategory ||
      byRule.leverageMultiple !== spec.leverageMultiple
    ) {
      mismatches.push(
        `${spec.code} ${spec.expectedName}: spec=(${spec.duplicateBenchmarkGroup},${spec.taxCategory},${spec.leverageMultiple}) vs rule=(${byRule.duplicateBenchmarkGroup},${byRule.taxCategory},${byRule.leverageMultiple})`,
      );
    }
  }
  assert.deepEqual(mismatches, [], `Stage 1 50종 스펙과 이름 분류기 불일치 발견:\n${mismatches.join('\n')}`);

  // 연금저축펀드 실물 적격 1x ETF 판정 검증 (B4-c)
  const checkEligible = (code: string, name: string) => {
    const spec = classifyKrxEtfFromMaster(code, name);
    return isPensionSavingsEligibleSpot1xEtf({
      instrumentKind: spec.instrumentKind,
      leverageMultiple: spec.leverageMultiple,
      role: spec.role,
      name,
    });
  };

  // 적격(실물/현물 1x 주식·섹터·국고채·KRX금현물)
  assert.equal(checkEligible('069500', 'KODEX 200'), true);
  assert.equal(checkEligible('133690', 'TIGER 미국나스닥100'), true);
  assert.equal(checkEligible('360750', 'TIGER 미국S&P500'), true);
  assert.equal(checkEligible('381180', 'TIGER 미국필라델피아반도체나스닥'), true);
  assert.equal(checkEligible('148070', 'KIWOOM 국고채10년'), true);
  assert.equal(checkEligible('411060', 'ACE KRX금현물'), true);

  // 부적격(선물·합성 1x 파생형, 2x 레버리지, 인버스, 단기금리 파킹, 개별 보통주)
  assert.equal(checkEligible('132030', 'KODEX 골드선물(H)'), false);
  assert.equal(checkEligible('261240', 'KODEX 미국달러선물'), false);
  assert.equal(checkEligible('305080', 'TIGER 미국채10년선물'), false);
  assert.equal(checkEligible('261220', 'KODEX WTI원유선물(H)'), false);
  assert.equal(checkEligible('292560', 'TIGER 일본엔선물'), false);
  assert.equal(checkEligible('200250', 'KIWOOM 인도Nifty50(합성)'), false);
  assert.equal(checkEligible('122630', 'KODEX 레버리지'), false);
  assert.equal(checkEligible('114800', 'KODEX 인버스'), false);
  assert.equal(checkEligible('252670', 'KODEX 200선물인버스2X'), false);
  assert.equal(checkEligible('153130', 'KODEX 단기채권'), false);
  const stockSpec = buildDomesticCommonStockSpec('005930', '삼성전자');
  assert.equal(
    isPensionSavingsEligibleSpot1xEtf({
      instrumentKind: stockSpec.instrumentKind,
      leverageMultiple: stockSpec.leverageMultiple,
      role: stockSpec.role,
      name: stockSpec.expectedName,
    }),
    false,
  );
});
