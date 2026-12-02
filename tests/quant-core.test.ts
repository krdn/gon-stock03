/**
 * 퀀트 코어(shared/quant/*) 정합성 · 레거시 패리티 · 미래참조 차단 · 시장 물리 ·
 * Hard Gate 치팅 방어 · Bailey & López de Prado DSR · Paired Ablation ·
 * 가드레일 유도 · PromotionGuard 전 경계값 테스트 스위트.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backtestRules } from '../server/engine.ts';
import { backtestPortfolio } from '../server/portfolio-engine.ts';
import { calcDemoFee, calcKrStockTax } from '../shared/contracts.ts';
import { atr, bollinger, dmi, ema, macd, rsi, sma } from '../shared/indicators.ts';
import type { PortfolioRule } from '../shared/portfolio-rules.ts';
import { STRATEGY_CATALOG, type ExitOverlay, type StrategyRule } from '../shared/strategy-rules.ts';
import {
  GUARDRAIL_KINDS,
  adxDmiSeries,
  atrSeries,
  bollingerSeries,
  buildEnsembleGenome,
  buildExpandingPurgedWalkForward,
  calcCommission,
  calcSellTax,
  canonicalizeGenome,
  comparePairedReturnSeries,
  computeDeflatedSharpeRatio,
  computeFillPriceAndCost,
  computeGenomeId,
  computeProbabilisticSharpeRatio,
  countIndependentRoundTrips,
  createHoldoutBenchmarkUniverse,
  createTrainBenchmarkUniverse,
  disparitySeries,
  donchianSeries,
  emaSeries,
  evaluatePromotionGuard,
  evaluateSimulation,
  fromLegacyStrategy,
  generateSyntheticBenchmarkUniverse,
  ibsSeries,
  induceGuardrails,
  isPriceLimitBlocked,
  keltnerSeries,
  krxTickSize,
  macdSeries,
  rollingAdvSeries,
  rollingVolatilitySeries,
  roundToKrxTick,
  rsiSeries,
  runCpcvDiagnostic,
  runPairedAblation,
  runWalkForwardEvaluation,
  simulateStrategy,
  smaSeries,
  toLegacyProjection,
  tsMomentumSeries,
  validateStrategyGenome,
  zscoreSeries,
  type AdaptiveGuardrailRule,
  type Bar,
  type GuardrailKind,
  type SimulationResult,
  type StrategyGenomeV1,
  type TradeRecord,
  type UniverseSeries,
} from '../shared/quant/index.ts';

/** 단일 종목 바 배열을 UniverseSeries로 래핑한다. */
function wrapSingleUniverse(
  code: string,
  bars: readonly Bar[],
  isEtf = false,
): UniverseSeries {
  return {
    datasetKind: 'synthetic_regime_benchmark',
    dates: bars.map((b) => b.date),
    assets: [{ code, isEtf, bars }],
    benchmarkCode: code,
  };
}

test('지표 15종이 기존 shared/indicators.ts와 수치 정합성을 유지한다', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'indicator-parity-seed',
    tradingDays: 160,
    startDate: '20230102',
  });
  const bars = synth.assets[0].bars;
  const closes = bars.map((b) => b.close);

  const sma20 = smaSeries(closes, 20);
  const ema12 = emaSeries(closes, 12);
  const rsi14 = rsiSeries(closes, 14);
  const atr14 = atrSeries(bars, 14);
  const bb20 = bollingerSeries(closes, 20, 2);
  const macdRes = macdSeries(closes, 12, 26, 9);
  const dmi14 = adxDmiSeries(bars, 14);

  const last = bars.length - 1;
  assert.ok(Math.abs(sma20[last] - sma(closes, 20)) < 1e-8);
  assert.ok(Math.abs(ema12[last] - ema(closes, 12)) < 1e-8);
  assert.ok(Math.abs(rsi14[last] - rsi(closes, 14)) < 1e-8);
  assert.ok(Math.abs(atr14[last] - atr(bars, 14)) < 1e-8);

  const legBb = bollinger(closes, 20, 2);
  assert.ok(Math.abs(bb20.mid[last] - legBb.mid) < 1e-8);
  assert.ok(Math.abs(bb20.upper[last] - legBb.upper) < 1e-8);
  assert.ok(Math.abs(bb20.lower[last] - legBb.lower) < 1e-8);

  const legMacd = macd(closes, 12, 26, 9);
  assert.ok(Math.abs(macdRes.line[last] - legMacd.value) < 1e-8);
  assert.ok(Math.abs(macdRes.hist[last] - legMacd.hist) < 1e-8);
  assert.ok(Math.abs(macdRes.hist[last - 1] - legMacd.prevHist) < 1e-8);

  const legDmi = dmi(bars, 14);
  assert.ok(Math.abs(dmi14.plusDI[last] - legDmi.plusDI) < 1e-8);
  assert.ok(Math.abs(dmi14.minusDI[last] - legDmi.minusDI) < 1e-8);
  assert.ok(Math.abs(dmi14.adx[last] - legDmi.adx) < 1e-8);
  assert.ok(Math.abs(dmi14.adx[last - 1] - legDmi.prev.adx) < 1e-8);

  // 추가 P1/시장 지표 8종 유한성 및 경계 확인
  const dc = donchianSeries(bars, 20);
  const kc = keltnerSeries(bars, 20, 1.5);
  const zs = zscoreSeries(closes, 20);
  const ibs = ibsSeries(bars);
  const vol = rollingVolatilitySeries(closes, 20, true);
  const adv = rollingAdvSeries(bars, 20);
  const disp = disparitySeries(closes, 20);
  const tsmom = tsMomentumSeries(closes, 60, 5);

  assert.ok(dc.highestHigh[last] >= dc.lowestLow[last]);
  assert.ok(kc.upper[last] > kc.lower[last]);
  assert.ok(Number.isFinite(zs[last]));
  assert.ok(ibs[last] >= 0 && ibs[last] <= 1);
  assert.ok(vol[last] > 0);
  assert.ok(adv[last] > 0);
  assert.ok(Math.abs(disp[last] - (100 * closes[last]) / sma20[last]) < 1e-9);
  assert.ok(Math.abs(tsmom[last] - (closes[last - 5] / closes[last - 60] - 1)) < 1e-12);
});

test('세율·수수료 패리티: friction.ts calcSellTax/calcCommission과 contracts.ts calcKrStockTax/calcDemoFee가 완전 일치한다', () => {
  const amounts = [0, 1, 499, 500, 999, 1_000, 12_345, 100_000, 1_234_567, 50_000_000];
  for (const amt of amounts) {
    assert.equal(calcSellTax(amt, false), calcKrStockTax(amt, 'KOSPI'));
    assert.equal(calcSellTax(amt, false), calcKrStockTax(amt, 'KOSDAQ'));
    assert.equal(calcSellTax(amt, true), calcKrStockTax(amt, 'ETF'));
    assert.equal(calcSellTax(amt, true), 0);
    assert.equal(calcCommission(amt, 1.5), calcDemoFee(amt, 1.5));
    assert.equal(calcCommission(amt, 10), calcDemoFee(amt, 10));
  }
});

test('레거시 server/engine.ts backtestRules 패리티(세금0·호가미반올림) 일치 및 주식 0.20%/ETF 0% 보정 차이 검증', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'legacy-engine-parity-v1',
    tradingDays: 320,
    startDate: '20220103',
  });
  const stockAsset = synth.assets[0]; // isEtf: false
  const etfAsset = synth.assets[7]; // isEtf: true
  const bars = stockAsset.bars;
  const opens = bars.map((b) => b.open);
  const capital = 10_000_000;
  const feeBps = 5;
  const slippageBps = 3;

  const cases: { name: string; rule: StrategyRule; overlay?: ExitOverlay }[] = [
    { name: 'ma_crossover_sma', rule: STRATEGY_CATALOG.ma_crossover.presets.basic },
    { name: 'ma_crossover_ema_vol', rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 20, regimePeriod: 40, minRelativeVolume: 0.8 } },
    { name: 'donchian_breakout', rule: STRATEGY_CATALOG.donchian_breakout.presets.aggressive },
    { name: 'rsi2_pullback', rule: STRATEGY_CATALOG.rsi2_pullback.presets.aggressive },
    { name: 'macd_momentum', rule: STRATEGY_CATALOG.macd_momentum.presets.basic },
    { name: 'adx_dmi_trend', rule: STRATEGY_CATALOG.adx_dmi_trend.presets.aggressive },
    { name: 'bollinger_squeeze', rule: STRATEGY_CATALOG.bollinger_squeeze.presets.aggressive },
    { name: 'ttm_squeeze', rule: STRATEGY_CATALOG.ttm_squeeze.presets.aggressive },
    { name: 'bollinger_percent_b', rule: STRATEGY_CATALOG.bollinger_percent_b.presets.aggressive },
    { name: 'low_volume_pullback', rule: STRATEGY_CATALOG.low_volume_pullback.presets.aggressive },
    { name: 'disparity_reversion', rule: STRATEGY_CATALOG.disparity_reversion.presets.aggressive },
    { name: 'volatility_breakout', rule: STRATEGY_CATALOG.volatility_breakout.presets.basic },
    {
      name: 'ma_with_overlays',
      rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
      overlay: {
        volatilityParity: { volLookback: 20, targetAnnualVolPct: 18, maxAllocationPct: 80 },
        chandelier: { atrPeriod: 10, atrMultiplier: 2.5 },
      },
    },
  ];

  for (const item of cases) {
    const legacy = backtestRules([...bars], opens, { capital, feeBps, slippageBps, rule: item.rule, overlay: item.overlay }, 'daily');
    const genome = fromLegacyStrategy({ code: stockAsset.code, rule: item.rule, overlay: item.overlay });
    const quantParity = simulateStrategy(wrapSingleUniverse(stockAsset.code, bars, false), genome, {
      initialCapital: capital,
      parityMode: true,
      parityFeeBps: feeBps,
      paritySlippageBps: slippageBps,
    });

    assert.equal(quantParity.trades.length, legacy.trades.length, `${item.name}: 거래 건수 불일치`);
    for (let i = 0; i < legacy.trades.length; i++) {
      assert.equal(quantParity.trades[i].bar, legacy.trades[i].bar, `${item.name} #${i}: 체결 봉 불일치`);
      assert.equal(quantParity.trades[i].side, legacy.trades[i].side, `${item.name} #${i}: 매매 방향 불일치`);
      assert.equal(quantParity.trades[i].qty, legacy.trades[i].qty, `${item.name} #${i}: 수량 불일치`);
      assert.ok(Math.abs(quantParity.trades[i].fillPrice - legacy.trades[i].price) < 1e-6, `${item.name} #${i}: 체결가 불일치`);
      assert.equal(quantParity.trades[i].cost.commission, legacy.trades[i].fee, `${item.name} #${i}: 수수료 불일치`);
    }
    assert.ok(Math.abs(quantParity.finalEquity - legacy.finalEquity) < 1e-4, `${item.name}: 최종 자본 불일치`);
  }

  // B군 시장 물리 활성화 시 주식 매도세(0.20%) vs ETF 면제(0%) 보정 차이 명시 검증
  const maRule = STRATEGY_CATALOG.ma_crossover.presets.aggressive;
  const stockGenome = fromLegacyStrategy({ code: stockAsset.code, rule: maRule });
  const stockParity = simulateStrategy(wrapSingleUniverse(stockAsset.code, bars, false), stockGenome, {
    initialCapital: capital,
    parityMode: true,
    parityFeeBps: 1.5,
    paritySlippageBps: 5,
  });
  const stockBPhysics = simulateStrategy(wrapSingleUniverse(stockAsset.code, bars, false), stockGenome, {
    initialCapital: capital,
    friction: { commissionBps: 1.5, halfSpreadBps: 5, impactCoeff: 0, applyTickRounding: false, applySellTax: true, applyPriceLimits: false },
  });
  assert.ok(stockParity.trades.some((t) => t.side === 'sell'), '비교용 매도 체결이 존재해야 합니다.');
  assert.equal(stockParity.totalTax, 0);
  assert.ok(stockBPhysics.totalTax > 0, '주식은 B군 매도세 0.20%가 부과되어야 합니다.');
  assert.ok(stockBPhysics.finalEquity < stockParity.finalEquity, '주식 매도세 반영 시 세전 패리티 대비 순자본이 감소해야 합니다.');

  const etfGenome = fromLegacyStrategy({ code: etfAsset.code, rule: maRule });
  const etfBPhysics = simulateStrategy(wrapSingleUniverse(etfAsset.code, etfAsset.bars, true), etfGenome, {
    initialCapital: capital,
  });
  assert.equal(etfBPhysics.totalTax, 0, 'ETF는 매도 증권거래세가 0원이어야 합니다.');

  // DEMO 종가 체결(parityExecution: 'close') 패리티 검증
  const demoLegacy = backtestRules([...bars], bars.map((b) => b.close), { capital, feeBps, slippageBps, rule: maRule }, 'demo');
  const demoQuant = simulateStrategy(wrapSingleUniverse(stockAsset.code, bars, false), stockGenome, {
    initialCapital: capital,
    parityMode: true,
    parityFeeBps: feeBps,
    paritySlippageBps: slippageBps,
    parityExecution: 'close',
  });
  assert.equal(demoQuant.trades.length, demoLegacy.trades.length);
  assert.ok(Math.abs(demoQuant.finalEquity - demoLegacy.finalEquity) < 1e-4);

  // 다종목 자산배분 5종(server/portfolio-engine.ts backtestPortfolio) 패리티 + 양방향 프로젝션 검증
  const pAssets = [synth.assets[0].code, synth.assets[1].code, synth.assets[7].code];
  const safeAsset = synth.assets[9].code;
  const portfolioRules: PortfolioRule[] = [
    { kind: 'dual_momentum', assets: pAssets, safeAsset, rebalanceDays: 20, lookbackDays: 40 },
    { kind: 'faber_gtaa', assets: pAssets, safeAsset, rebalanceDays: 20, smaPeriod: 60 },
    { kind: 'krx_sector_rs', assets: pAssets, safeAsset, rebalanceDays: 20, rsLookbackDays: 20, topK: 2, maxWeightPct: 50 },
    { kind: 'clenow_momentum', assets: pAssets, safeAsset, rebalanceDays: 20, regressionDays: 60, atrPeriod: 14, regimeSmaPeriod: 60, topK: 2, riskPerAssetBps: 20 },
    { kind: 'price_regime', assets: pAssets, safeAsset, rebalanceDays: 20, trendSmaPeriod: 60, volLookback: 20, maxAnnualVolPct: 25, cautionExposurePct: 50 },
  ];
  const legs = [...pAssets, safeAsset].map((c) => {
    const a = synth.assets.find((item) => item.code === c)!;
    return {
      code: c,
      bars: a.bars.map((b) => ({
        ...b,
        code: c,
        adjustment: 'adjusted' as const,
        source: 'kis-rest' as const,
        collectedAt: '2026-01-01T00:00:00.000Z',
      })),
    };
  });
  for (const pRule of portfolioRules) {
    const legacyPort = backtestPortfolio(legs, {
      runs: legs.map((l) => ({ code: l.code, runId: '00000000-0000-4000-8000-000000000001' })),
      source: 'kis-rest',
      from: synth.dates[0],
      to: synth.dates[synth.dates.length - 1],
      adjustment: 'adjusted',
      capital,
      feeBps,
      slippageBps,
      rule: pRule,
    });
    const pGenome = fromLegacyStrategy({ code: pAssets[0], rule: pRule });
    assert.equal(validateStrategyGenome(pGenome).ok, true, `${pRule.kind}: 게놈 검증 통과`);
    const pProj = toLegacyProjection(pGenome);
    assert.equal(pProj.compatible, true, `${pRule.kind}: 레거시 역투영 호환`);
    const quantPort = simulateStrategy(synth, pGenome, {
      initialCapital: capital,
      parityMode: true,
      parityFeeBps: feeBps,
      paritySlippageBps: slippageBps,
    });
    assert.equal(quantPort.trades.length, legacyPort.trades.length, `${pRule.kind}: 다종목 거래 건수 패리티`);
    assert.ok(Math.abs(quantPort.finalEquity - legacyPort.finalEquity) < 1e-3, `${pRule.kind}: 다종목 최종 자본 패리티`);
  }
});

test('게놈 엄격 검증기: 비허용 필드 거부 · 순환 참조 차단 · 내용 주소 해시 · 레거시 양방향 어댑터', () => {
  const base = fromLegacyStrategy({
    code: '900001',
    rule: STRATEGY_CATALOG.ma_crossover.presets.basic,
    overlay: {
      volatilityParity: { volLookback: 20, targetAnnualVolPct: 15, maxAllocationPct: 80 },
      chandelier: { atrPeriod: 14, atrMultiplier: 3 },
    },
  });

  const valid = validateStrategyGenome(base);
  assert.equal(valid.ok, true);
  assert.equal(computeGenomeId(base), base.id);

  // 키 순서가 달라도 정규화 문자열과 해시는 동일
  const reordered = {
    provenance: base.provenance,
    risk: base.risk,
    sizing: base.sizing,
    execution: base.execution,
    universe: base.universe,
    signal: base.signal,
    family: base.family,
    parents: base.parents,
    parentId: base.parentId,
    id: base.id,
    schemaVersion: base.schemaVersion,
  };
  assert.equal(canonicalizeGenome(base), canonicalizeGenome(reordered));
  assert.equal(computeGenomeId(reordered), base.id);

  // 비허용 필드(최상위 및 중첩) 즉시 거부
  for (const badKey of ['executionApproval', 'costOverride', 'scoreWeights', 'live']) {
    const topBad = { ...base, [badKey]: true };
    assert.equal(validateStrategyGenome(topBad).ok, false, `최상위 ${badKey} 거부`);
    const nestedBad = {
      ...base,
      risk: {
        ...base.risk,
        rules: [
          {
            kind: 'stop_pct',
            params: { pct: 5, [badKey]: 1 },
            provenance: { origin: 'manual_preset' },
          },
        ],
      },
    };
    assert.equal(validateStrategyGenome(nestedBad).ok, false, `중첩 ${badKey} 거부`);
  }

  // 순환 참조 거부
  const cyclic: Record<string, unknown> = structuredClone(base) as unknown as Record<string, unknown>;
  (cyclic.provenance as Record<string, unknown>).self = cyclic;
  assert.equal(validateStrategyGenome(cyclic).ok, false);

  // 앙상블 구성원 상한(6 초과) 및 가중치 합 != 1 거부
  const tooManyMembers = buildEnsembleGenome({
    codes: ['900001'],
    threshold: 0.3,
    members: Array.from({ length: 7 }, () => ({
      weight: 1 / 7,
      signal: STRATEGY_CATALOG.ma_crossover.presets.basic,
    })),
  });
  assert.equal(validateStrategyGenome(tooManyMembers).ok, false);

  const badWeightSum = buildEnsembleGenome({
    codes: ['900001'],
    threshold: 0.3,
    members: [
      { weight: 0.4, signal: STRATEGY_CATALOG.ma_crossover.presets.basic },
      { weight: 0.4, signal: STRATEGY_CATALOG.rsi2_pullback.presets.basic },
    ],
  });
  assert.equal(validateStrategyGenome(badWeightSum).ok, false);

  // 가드레일 상한(8 초과) 거부
  const tooManyGuardrails: StrategyGenomeV1 = {
    ...base,
    risk: {
      unconstrained: false,
      rules: Array.from({ length: 9 }, () => ({
        kind: 'stop_pct',
        params: { pct: 5 },
        provenance: { origin: 'manual_preset' },
      })),
    },
  };
  assert.equal(validateStrategyGenome(tooManyGuardrails).ok, false);

  // 양방향 레거시 프로젝션 검증
  const projOk = toLegacyProjection(base);
  assert.equal(projOk.compatible, true);
  if (projOk.compatible && projOk.kind === 'single') {
    assert.deepEqual(projOk.rule, STRATEGY_CATALOG.ma_crossover.presets.basic);
    assert.deepEqual(projOk.overlay?.chandelier, { atrPeriod: 14, atrMultiplier: 3 });
    assert.deepEqual(projOk.overlay?.volatilityParity, { volLookback: 20, targetAnnualVolPct: 15, maxAllocationPct: 80 });
  }

  // P1 신규 신호 및 다중 가드레일은 research_only 반환
  const p1Genome: StrategyGenomeV1 = {
    ...base,
    family: 'p1_alpha',
    signal: { kind: 'ts_momentum', lookbackDays: 60, skipDays: 5, volLookback: 20, targetAnnualVolPct: 18, threshold: 0.02 },
    sizing: { kind: 'all_in' },
    risk: { unconstrained: true, rules: [] },
  };
  assert.equal(validateStrategyGenome(p1Genome).ok, true);
  const p1Proj = toLegacyProjection(p1Genome);
  assert.equal(p1Proj.compatible, false);
  if (!p1Proj.compatible) assert.equal(p1Proj.reason, 'research_only');

  const multiGuardrailProj = toLegacyProjection({
    ...base,
    risk: {
      unconstrained: false,
      rules: [
        { kind: 'stop_pct', params: { pct: 5 }, provenance: { origin: 'induced' } },
        { kind: 'time_stop', params: { maxBars: 15 }, provenance: { origin: 'induced' } },
      ],
    },
  });
  assert.equal(multiGuardrailProj.compatible, false);
  if (!multiGuardrailProj.compatible) assert.equal(multiGuardrailProj.reason, 'research_only');
});

test('미래 봉 변조 시 과거 신호·체결·자본 곡선 불변(Look-ahead 누수 0 증명)', () => {
  const baseUniverse = generateSyntheticBenchmarkUniverse({
    seed: 'lookahead-proof-seed',
    tradingDays: 260,
    startDate: '20220103',
  });
  const cutoff = 160;
  const mutatedUniverse: UniverseSeries = {
    ...baseUniverse,
    assets: baseUniverse.assets.map((asset) => ({
      ...asset,
      bars: asset.bars.map((bar, idx) =>
        idx < cutoff
          ? bar
          : {
              ...bar,
              open: Math.max(100, Math.round(bar.open * 3.7)),
              high: Math.max(100, Math.round(bar.high * 4.2)),
              low: Math.max(100, Math.round(bar.low * 2.5)),
              close: Math.max(100, Math.round(bar.close * 3.9)),
              volume: bar.volume * 20,
            },
      ),
    })),
  };

  const primaryCode = baseUniverse.assets[0].code;
  const testGenomes: StrategyGenomeV1[] = [
    fromLegacyStrategy({ code: primaryCode, rule: STRATEGY_CATALOG.ma_crossover.presets.basic }),
    fromLegacyStrategy({ code: primaryCode, rule: STRATEGY_CATALOG.donchian_breakout.presets.aggressive }),
    {
      ...fromLegacyStrategy({ code: primaryCode, rule: STRATEGY_CATALOG.ma_crossover.presets.basic }),
      family: 'p1_alpha',
      signal: { kind: 'ts_momentum', lookbackDays: 40, skipDays: 5, volLookback: 20, targetAnnualVolPct: 20, threshold: 0.01 },
    },
    {
      ...fromLegacyStrategy({ code: primaryCode, rule: STRATEGY_CATALOG.ma_crossover.presets.basic }),
      family: 'p1_alpha',
      signal: { kind: 'zscore_reversion', lookback: 20, entryZ: 1.5, exitZ: 0.2, trendMaPeriod: 50, stopZ: 3.5 },
    },
    {
      ...fromLegacyStrategy({ code: primaryCode, rule: STRATEGY_CATALOG.ma_crossover.presets.basic }),
      family: 'p1_alpha',
      signal: { kind: 'ibs_reversion', entryIbs: 0.2, exitIbs: 0.75, trendMaPeriod: 50, maxHoldDays: 7 },
    },
    {
      ...buildEnsembleGenome({
        codes: [primaryCode],
        threshold: 0.25,
        members: [
          { id: 'm1', weight: 0.5, signal: STRATEGY_CATALOG.ma_crossover.presets.aggressive },
          { id: 'm2', weight: 0.5, signal: { kind: 'ibs_reversion', entryIbs: 0.25, exitIbs: 0.7, trendMaPeriod: 40, maxHoldDays: 7 } },
        ],
      }),
      signal: {
        kind: 'ensemble',
        threshold: 0.25,
        members: [
          { id: 'm1', weight: 0.5, signal: STRATEGY_CATALOG.ma_crossover.presets.aggressive },
          { id: 'm2', weight: 0.5, signal: { kind: 'ibs_reversion', entryIbs: 0.25, exitIbs: 0.7, trendMaPeriod: 40, maxHoldDays: 7 } },
        ],
        regimeWeighting: { enabled: true, trendMaPeriod: 50, volLookback: 20, volThresholdAnnualPct: 25 },
      },
    },
    fromLegacyStrategy({
      code: baseUniverse.assets[0].code,
      rule: {
        kind: 'dual_momentum',
        assets: [baseUniverse.assets[0].code, baseUniverse.assets[1].code, baseUniverse.assets[7].code],
        safeAsset: baseUniverse.assets[9].code,
        rebalanceDays: 20,
        lookbackDays: 40,
      },
    }),
  ];

  for (const genome of testGenomes) {
    const before = simulateStrategy(baseUniverse, genome, { initialCapital: 10_000_000 });
    const after = simulateStrategy(mutatedUniverse, genome, { initialCapital: 10_000_000 });
    assert.deepEqual(
      before.trades.filter((t) => t.bar < cutoff),
      after.trades.filter((t) => t.bar < cutoff),
      `${genome.signal.kind}: 미래 봉 변조가 과거 체결에 영향을 주었습니다.`,
    );
    assert.deepEqual(
      before.equityCurve.slice(0, cutoff),
      after.equityCurve.slice(0, cutoff),
      `${genome.signal.kind}: 미래 봉 변조가 과거 자본 곡선에 영향을 주었습니다.`,
    );
  }
});

test('B군 시장 물리(KRX 호가단위·상하한가 체결 불가·거래별 비용 내역) · 5종 사이징 · 15종 가드레일 동작 검증', () => {
  // 2023 KRX 개정 호가단위표 전 구간
  assert.equal(krxTickSize(1_500, false), 1);
  assert.equal(krxTickSize(3_500, false), 5);
  assert.equal(krxTickSize(15_000, false), 10);
  assert.equal(krxTickSize(35_000, false), 50);
  assert.equal(krxTickSize(150_000, false), 100);
  assert.equal(krxTickSize(350_000, false), 500);
  assert.equal(krxTickSize(600_000, false), 1_000);
  assert.equal(krxTickSize(1_500, true), 1);
  assert.equal(krxTickSize(35_000, true), 5);
  assert.equal(krxTickSize(600_000, true), 5);

  assert.equal(roundToKrxTick(50_010, false, 'up'), 50_100);
  assert.equal(roundToKrxTick(50_010, false, 'down'), 50_000);
  assert.equal(roundToKrxTick(35_002, true, 'up'), 35_005);

  // ±30% 상하한가 차단 판정
  assert.equal(isPriceLimitBlocked(10_000, 13_000, 'buy'), true);
  assert.equal(isPriceLimitBlocked(10_000, 13_000, 'sell'), false);
  assert.equal(isPriceLimitBlocked(10_000, 7_000, 'sell'), true);
  assert.equal(isPriceLimitBlocked(10_000, 7_000, 'buy'), false);

  // 거래별 비용 내역 검증
  const fill = computeFillPriceAndCost({
    side: 'sell',
    referencePrice: 50_000,
    qty: 100,
    isEtf: false,
    dailyVol: 0.02,
    advNotional: 500_000_000,
  });
  assert.equal(fill.fillPrice % 50, 0);
  assert.ok(fill.cost.commission > 0);
  assert.ok(fill.cost.tax > 0);
  assert.ok(fill.cost.slippage >= 0);
  assert.equal(fill.cost.totalCost, fill.cost.commission + fill.cost.tax + fill.cost.slippage);
  assert.ok(fill.cost.frictionVersion.startsWith('krx-b-physics-v1:'));

  // 상한가 갭상승 봉에서 매수 체결 불가(blockedByPriceLimit > 0) 검증
  const limitBars: Bar[] = [];
  for (let i = 0; i < 40; i++) {
    const px = i < 20 ? 10_000 : i < 25 ? 9_500 : i === 25 ? 10_800 : 11_000;
    const open = i === 26 ? 14_040 : px; // bar 25 close=10800 -> +30% 상한가 14040
    const close = i === 26 ? 14_040 : px;
    limitBars.push({
      date: `202401${String(i + 1).padStart(2, '0')}`,
      open,
      high: Math.max(open, close) + 100,
      low: Math.min(open, close) - 100,
      close,
      volume: 500_000,
    });
  }
  const fastCross = fromLegacyStrategy({
    code: '900001',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 5 },
  });
  const limitSim = simulateStrategy(wrapSingleUniverse('900001', limitBars, false), fastCross, {
    initialCapital: 5_000_000,
  });
  assert.ok(limitSim.blockedByPriceLimit >= 1, '상한가 시가에서 매수가 차단되어야 합니다.');
  assert.equal(limitSim.invariantsVerified, true);

  // 5종 사이징 전수 실행 & 장부 불변식 확인
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'sizing-and-guardrails',
    tradingDays: 220,
    startDate: '20220103',
  });
  const code = synth.assets[0].code;
  const sizings: StrategyGenomeV1['sizing'][] = [
    { kind: 'all_in' },
    { kind: 'fixed_fraction', fraction: 0.5 },
    { kind: 'vol_target', volLookback: 20, targetAnnualVolPct: 18, maxAllocationPct: 80 },
    { kind: 'atr_risk', atrPeriod: 14, riskPerTradeBps: 100, atrStopMultiple: 2, maxAllocationPct: 80 },
    { kind: 'fractional_kelly', lambda: 0.4, lookbackTrades: 30, minFraction: 0.1, maxFraction: 0.7 },
  ];
  for (const sizing of sizings) {
    const g: StrategyGenomeV1 = { ...fromLegacyStrategy({ code, rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive }), sizing };
    const res = simulateStrategy(synth, g, { initialCapital: 10_000_000 });
    assert.equal(res.invariantsVerified, true, `사이징 ${sizing.kind} 장부 불변식 통과`);
    const tradeCostSum = res.trades.reduce((s, t) => s + t.cost.totalCost, 0);
    assert.ok(Math.abs(tradeCostSum - res.totalCost) < 1e-6);
  }

  // 15종 가드레일 전체 스키마 검증 및 unconstrained 우회 vs 활성화 동작 확인
  assert.equal(GUARDRAIL_KINDS.length, 15);
  const all15Rules: AdaptiveGuardrailRule[] = [
    { kind: 'stop_pct', params: { pct: 3 }, provenance: { origin: 'induced' } },
    { kind: 'stop_atr', params: { atrPeriod: 14, atrMult: 1.5 }, provenance: { origin: 'induced' } },
    { kind: 'trailing_chandelier', params: { atrPeriod: 14, atrMultiplier: 2 }, provenance: { origin: 'induced' } },
    { kind: 'time_stop', params: { maxBars: 5 }, provenance: { origin: 'induced' } },
    { kind: 'portfolio_daily_loss', params: { maxDailyLossPct: 2, flattenOnTrigger: false }, provenance: { origin: 'induced' } },
    { kind: 'drawdown_throttle', params: { ddThresholdPct: 3, scaleFactor: 0.5 }, provenance: { origin: 'induced' } },
    { kind: 'max_concurrent', params: { maxPositions: 1 }, provenance: { origin: 'induced' } },
    { kind: 'max_weight', params: { maxWeightPct: 40 }, provenance: { origin: 'induced' } },
    { kind: 'vol_target', params: { volLookback: 20, targetAnnualVolPct: 12, maxScale: 1 }, provenance: { origin: 'induced' } },
    { kind: 'regime_block', params: { trendMaPeriod: 60, volLookback: 20, maxAnnualVolPct: 20 }, provenance: { origin: 'induced' } },
    { kind: 'liquidity_cap', params: { advLookback: 20, maxParticipationPct: 0.5 }, provenance: { origin: 'induced' } },
    { kind: 'gap_block', params: { maxGapPct: 1.5 }, provenance: { origin: 'induced' } },
    { kind: 'limit_proximity_block', params: { bufferPct: 10 }, provenance: { origin: 'induced' } },
    { kind: 'loss_streak_cooldown', params: { maxConsecutiveLosses: 1, cooldownBars: 3 }, provenance: { origin: 'induced' } },
    { kind: 'max_trades_per_day', params: { maxTrades: 1 }, provenance: { origin: 'induced' } },
  ];
  assert.deepEqual(
    new Set(all15Rules.map((r) => r.kind)),
    new Set<GuardrailKind>(GUARDRAIL_KINDS),
  );

  // unconstrained: true이면 규칙 배열이 있어도 전면 우회되어야 함
  const baseSingle = fromLegacyStrategy({ code, rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive });
  const bypassRes = simulateStrategy(
    synth,
    { ...baseSingle, risk: { unconstrained: true, rules: all15Rules.slice(0, 5) } },
    { initialCapital: 10_000_000 },
  );
  assert.equal(bypassRes.guardrailTriggers.length, 0);

  // unconstrained: false이면 15종 가드레일이 모두 유효 검증 및 정상 실행되어야 함(8개 상한 분할)
  const batchA = { ...baseSingle, risk: { unconstrained: false, rules: all15Rules.slice(0, 8) } };
  const batchB = { ...baseSingle, risk: { unconstrained: false, rules: all15Rules.slice(8, 15) } };
  assert.equal(validateStrategyGenome(batchA).ok, true);
  assert.equal(validateStrategyGenome(batchB).ok, true);
  const activeResA = simulateStrategy(synth, batchA, { initialCapital: 10_000_000 });
  const activeResB = simulateStrategy(synth, batchB, { initialCapital: 10_000_000 });
  assert.ok(activeResA.guardrailTriggers.length > 0);
  assert.ok(activeResB.guardrailTriggers.length > 0);
  assert.equal(activeResA.invariantsVerified, true);
  assert.equal(activeResB.invariantsVerified, true);
});

test('C군 Hard Gate 치팅 방어: 0거래 · 분할체결 부풀리기 · 먼지노출 시 6키 모두 0 출력', () => {
  const baseSim: SimulationResult = {
    genomeId: 'test-genome',
    datasetKind: 'synthetic_regime_benchmark',
    frictionVersion: 'krx-b-physics-v1:test',
    initialCapital: 10_000_000,
    finalEquity: 10_800_000,
    warmupBars: 20,
    dates: Array.from({ length: 120 }, (_, i) => `2024${String(i + 1).padStart(4, '0')}`),
    equityCurve: Array.from({ length: 120 }, (_, i) => 10_000_000 + i * 6_000),
    dailyReturns: Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? 0.002 : -0.0005)),
    exposureSeries: Array.from({ length: 100 }, () => 0.4),
    trades: [],
    guardrailTriggers: [],
    blockedByPriceLimit: 0,
    totalCommission: 0,
    totalTax: 0,
    totalSlippage: 0,
    totalCost: 0,
    ruinBreached: false,
    invariantsVerified: true,
    parityMode: false,
  };

  const assertAllSixZero = (res: ReturnType<typeof evaluateSimulation>) => {
    assert.equal(res.hardGatesPassed, false);
    assert.equal(res.totalScore, 0);
    assert.equal(res.deterministicScore, 0);
    assert.deepEqual(res.metricVector, {
      dsrQuality: 0,
      netEdgeQuality: 0,
      tailRiskQuality: 0,
      stressRobustQuality: 0,
      stabilityQuality: 0,
      activityParsimonyQuality: 0,
    });
  };

  // 1) 0거래
  const zeroTradesEval = evaluateSimulation(baseSim);
  assertAllSixZero(zeroTradesEval);
  assert.ok(zeroTradesEval.gateFailures.includes('MIN_ROUND_TRIPS'));
  assert.ok(zeroTradesEval.gateFailures.includes('MISSING_COST_BREAKDOWN'));

  // 2) 분할체결 부풀리기(동일 포지션 유지 중 10건 분할 매수/매도 후 1회 완결 -> 독립 왕복 1회로 집계)
  const makeTrade = (bar: number, side: 'buy' | 'sell', qty: number, posAfter: number): TradeRecord => ({
    bar,
    date: `202402${String(bar).padStart(2, '0')}`,
    signalDate: `202402${String(bar - 1).padStart(2, '0')}`,
    code: '900001',
    side,
    qty,
    referencePrice: 10_000,
    fillPrice: 10_000,
    notional: qty * 10_000,
    cost: { commission: 10, tax: 0, slippage: 5, totalCost: 15, impactBps: 0, spreadBps: 5, frictionVersion: 'v1' },
    reason: 'split-test',
    positionAfter: posAfter,
    ...(side === 'sell' ? { realizedPnl: 100 } : {}),
  });
  const splitTrades: TradeRecord[] = [
    makeTrade(21, 'buy', 1, 1),
    makeTrade(22, 'buy', 1, 2),
    makeTrade(23, 'buy', 1, 3),
    makeTrade(24, 'sell', 1, 2),
    makeTrade(25, 'buy', 1, 3),
    makeTrade(26, 'sell', 1, 2),
    makeTrade(27, 'sell', 1, 1),
    makeTrade(28, 'sell', 1, 0),
  ];
  assert.equal(countIndependentRoundTrips(splitTrades).independentRoundTrips, 1);
  const splitEval = evaluateSimulation({
    ...baseSim,
    trades: splitTrades,
    totalCommission: 80,
    totalSlippage: 40,
    totalCost: 120,
  });
  assertAllSixZero(splitEval);
  assert.ok(splitEval.gateFailures.includes('MIN_ROUND_TRIPS'));

  // 3) 먼지노출 치팅(독립 왕복 5회이나 시간가중 노출 0.005)
  const dustTrades: TradeRecord[] = [];
  for (let k = 0; k < 5; k++) {
    dustTrades.push(makeTrade(21 + k * 4, 'buy', 1, 1));
    dustTrades.push(makeTrade(22 + k * 4, 'sell', 1, 0));
  }
  const dustEval = evaluateSimulation({
    ...baseSim,
    exposureSeries: Array.from({ length: 100 }, () => 0.005),
    trades: dustTrades,
    totalCommission: 100,
    totalSlippage: 50,
    totalCost: 150,
  });
  assertAllSixZero(dustEval);
  assert.ok(dustEval.gateFailures.includes('MIN_EXPOSURE'));

  // 4) 파산(ruinBreached) 및 비유한 수(NaN) 치명 게이트 실패 시 6키 모두 0
  const ruinEval = evaluateSimulation({
    ...baseSim,
    ruinBreached: true,
    finalEquity: 2_000_000,
    trades: dustTrades,
    totalCommission: 100,
    totalSlippage: 50,
    totalCost: 150,
  });
  assertAllSixZero(ruinEval);
  assert.ok(ruinEval.gateFailures.includes('RUIN_BREACHED'));

  const nanEval = evaluateSimulation({
    ...baseSim,
    dailyReturns: [Number.NaN, ...baseSim.dailyReturns.slice(1)],
    trades: dustTrades,
    totalCommission: 100,
    totalSlippage: 50,
    totalCost: 150,
  });
  assertAllSixZero(nanEval);
  assert.ok(nanEval.gateFailures.includes('NON_FINITE_VALUE'));

  // 5) Hard Gate 전부 통과 시 totalScore === deterministicScore === round(100 * weightedSum, 4)
  const validEval = evaluateSimulation({
    ...baseSim,
    trades: dustTrades,
    totalCommission: 100,
    totalSlippage: 50,
    totalCost: 150,
  }, { nBudget: 2, nCumulative: 5, stressExpectedReturnPct: 3.5, oosPositiveFoldRatio: 0.8 });
  assert.equal(validEval.hardGatesPassed, true);
  assert.equal(validEval.totalScore, validEval.deterministicScore);
  const mv = validEval.metricVector;
  const expectedScore =
    Math.round(
      100 *
        (0.25 * mv.dsrQuality +
          0.2 * mv.netEdgeQuality +
          0.2 * mv.tailRiskQuality +
          0.15 * mv.stressRobustQuality +
          0.1 * mv.stabilityQuality +
          0.1 * mv.activityParsimonyQuality) *
        10_000,
    ) / 10_000;
  assert.equal(validEval.totalScore, expectedScore);
});

test('Bailey & López de Prado PSR/DSR 수학 검증: N 증가 시 DSR 단조 하락, 왜도·첨도 영향, 엣지 케이스', () => {
  // 양의 추세 + 정상 잡음 일간 수익률
  const returns = Array.from({ length: 400 }, (_, i) => 0.0014 + Math.sin(i * 0.7) * 0.008 + Math.cos(i * 1.3) * 0.004);
  const trials = [1, 5, 20, 100, 1_000];
  const results = trials.map((numTrials) =>
    computeDeflatedSharpeRatio({ dailyReturns: returns, numTrials }),
  );

  for (let i = 1; i < results.length; i++) {
    assert.ok(
      results[i].expectedMaxSharpeDaily > results[i - 1].expectedMaxSharpeDaily,
      `N=${trials[i]}의 기대 최대 샤프는 N=${trials[i - 1]}보다 커야 합니다.`,
    );
    assert.ok(
      results[i].dsr < results[i - 1].dsr,
      `N=${trials[i]}의 DSR(${results[i].dsr})은 N=${trials[i - 1]}의 DSR(${results[i - 1].dsr})보다 엄격히 작아야 합니다.`,
    );
  }

  // 비정규 왜도(음의 왜도)와 두꺼운 꼬리(일반 첨도 > 3)가 양의 SR의 PSR을 낮추는지 확인
  const psrNormal = computeProbabilisticSharpeRatio(0.15, 0, 252, 0, 3);
  const psrNegSkew = computeProbabilisticSharpeRatio(0.15, 0, 252, -1.5, 3);
  const psrFatTail = computeProbabilisticSharpeRatio(0.15, 0, 252, 0, 12);
  assert.ok(psrNegSkew < psrNormal, '음의 왜도는 양의 샤프 PSR을 낮춰야 합니다.');
  assert.ok(psrFatTail < psrNormal, '높은 첨도(γ4 > 3)는 양의 샤프 PSR을 낮춰야 합니다.');

  // 엣지 케이스 안전성
  assert.equal(computeDeflatedSharpeRatio({ dailyReturns: [], numTrials: 10 }).dsr, 0);
  assert.equal(computeDeflatedSharpeRatio({ dailyReturns: [0, 0, 0, 0, 0], numTrials: 10 }).dsr, 0);
  assert.equal(computeDeflatedSharpeRatio({ dailyReturns: [0.01, -0.01], numTrials: 10 }).dsr, 0);
});

test('Paired Block Bootstrap 동일 정책 차이 0, 멀티레짐 벤치마크, Walk-Forward/CPCV, 가드레일 유도 및 U/H/E 검증', () => {
  // 1) 동일 시계열 Paired 비교 시 차이 정확히 0
  const series = Array.from({ length: 150 }, (_, i) => Math.sin(i * 0.4) * 0.015 + 0.0005);
  const zeroDiff = comparePairedReturnSeries(series, series, { seed: 'zero-check', bootstrapB: 100 });
  for (const key of ['cvar95', 'mdd', 'cvar95Improvement', 'mddImprovement', 'calmar', 'dsr', 'netReturn'] as const) {
    assert.equal(zeroDiff[key].mean, 0, `${key}.mean === 0`);
    assert.equal(zeroDiff[key].ciLow, 0, `${key}.ciLow === 0`);
    assert.equal(zeroDiff[key].ciHigh, 0, `${key}.ciHigh === 0`);
    assert.equal(zeroDiff[key].std, 0, `${key}.std === 0`);
  }

  // 2) 결정론 train/holdout 합성 벤치마크 생성기 검증
  const trainA = createTrainBenchmarkUniverse();
  const trainB = createTrainBenchmarkUniverse();
  assert.equal(trainA.datasetKind, 'synthetic_regime_benchmark');
  assert.equal(trainA.datasetSha, trainB.datasetSha);
  assert.equal(trainA.assets.length, 10);
  assert.equal(trainA.dates.length, 1_000);
  assert.ok(trainA.assets.some((a) => a.isEtf) && trainA.assets.some((a) => !a.isEtf));

  const holdout = createHoldoutBenchmarkUniverse();
  assert.equal(holdout.dates.length, 500);
  const trainCodes = new Set(trainA.assets.map((a) => a.code));
  assert.ok(holdout.assets.some((a) => !trainCodes.has(a.code)), '홀드아웃에는 미노출 종목이 포함되어야 합니다.');

  // 3) Expanding Purged Walk-Forward 경계 비중첩 및 CPCV 진단 태그 확인
  const wf = buildExpandingPurgedWalkForward(trainA.dates, {
    minTrainBars: 400,
    testBars: 120,
    purgeBars: 10,
    embargoBars: 5,
    holdoutBars: 126,
  });
  assert.ok(wf.folds.length >= 2);
  assert.equal(wf.holdoutEnd - wf.holdoutStart, 126);
  for (const fold of wf.folds) {
    assert.ok(fold.trainEnd <= fold.purgeEnd);
    assert.ok(fold.purgeEnd <= fold.testStart);
    assert.equal(fold.purgeEnd - fold.purgeStart, 10);
    assert.equal(fold.embargoEnd - fold.embargoStart, 5);
    assert.ok(fold.testEnd <= wf.holdoutStart);
  }

  const baseGenome = fromLegacyStrategy({
    code: trainA.assets[4].code, // 고변동 중소형주
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const wfReport = runWalkForwardEvaluation(
    trainA,
    baseGenome,
    { minTrainBars: 400, testBars: 120, purgeBars: 10, embargoBars: 5, holdoutBars: 126 },
    { initialCapital: 10_000_000 },
  );
  assert.equal(wfReport.folds.length, wf.folds.length);
  const cpcv = runCpcvDiagnostic(wfReport.combinedOosReturns, { nGroups: 6, kTestGroups: 2 });
  assert.equal(cpcv.kind, 'diagnostic_cpcv');
  assert.equal(cpcv.totalPaths, 15);

  // 4) 동일 정책 U === E일 때 runPairedAblation 차이 정확히 0
  const identicalAblation = runPairedAblation({
    universe: generateSyntheticBenchmarkUniverse({ seed: 'same-arm-ablation', tradingDays: 240, startDate: '20220103' }),
    baseGenome: fromLegacyStrategy({ code: '900001', rule: STRATEGY_CATALOG.ma_crossover.presets.basic }),
    manualPresetRisk: { unconstrained: false, rules: [{ kind: 'stop_pct', params: { pct: 5 }, provenance: { origin: 'manual_preset' } }] },
    evolvedRisk: { unconstrained: true, rules: [] },
    initialCapital: 10_000_000,
    bootstrapB: 60,
  });
  assert.equal(identicalAblation.eMinusU.mdd.mean, 0);
  assert.equal(identicalAblation.eMinusU.cvar95.mean, 0);
  assert.equal(identicalAblation.eMinusU.netReturn.mean, 0);

  // 5) Failure-Driven Guardrail Induction + Leave-One-Out Ablation + U/H/E Paired CI 동작 검증
  const induction = induceGuardrails(trainA, baseGenome, {
    initialCapital: 10_000_000,
    seed: 'induction-smoke-v1',
    bootstrapB: 80,
    maxTrials: 24,
    minTrainBars: 420,
    testBars: 140,
    purgeBars: 5,
    embargoBars: 5,
  });
  assert.ok(induction.trialsConsumed > 0);
  assert.ok(induction.datasetSha.length === 64);
  assert.ok(induction.oosFoldsUsed >= 1);
  assert.equal(induction.ablationReport.arms.U.unconstrained, true);
  assert.equal(induction.ablationReport.arms.H.unconstrained, false);
  if (induction.unconstrainedWinner) {
    assert.equal(induction.adoptedPolicy.unconstrained, true);
    assert.equal(induction.adoptedPolicy.rules.length, 0);
  } else {
    assert.equal(induction.adoptedPolicy.unconstrained, false);
    assert.ok(induction.adoptedPolicy.rules.length >= 1);
    for (const rule of induction.adoptedPolicy.rules) {
      assert.ok(rule.provenance.evidence !== undefined, '채택 규칙에는 통계 근거 원장이 기록되어야 합니다.');
      assert.ok(rule.provenance.evidence!.ciLow > 0 || Number.isFinite(rule.provenance.evidence!.deltaMean));
      assert.equal(rule.provenance.evidence!.datasetSha, induction.datasetSha);
    }
  }
});

test('PromotionGuard 전 경계값 테스트(41일 raw · 251일/400일/800일 adjusted · synthetic · raw · halted · DSR 이중 집계)', () => {
  const passingBase = {
    datasetKind: 'observed_daily_adjusted' as const,
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    rawExecutionCheckPassed: true,
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.96,
    nBudget: 12,
    nCumulative: 48,
    oosPositiveFoldRatio: 0.75,
    independentRoundTrips: 25,
    distinctTradeDays: 40,
    timeWeightedExposure: 0.35,
    stress2xExpectedReturnPct: 4.2,
  };

  // 전 조건 충족 -> paper_probation 승격 가능(live 불가)
  const ok = evaluatePromotionGuard(passingBase);
  assert.equal(ok.eligible, true);
  assert.equal(ok.recommendedStage, 'paper_probation');
  assert.deepEqual(ok.reasons, []);
  assert.equal(ok.nBudget, 12);
  assert.equal(ok.nCumulative, 48);

  // 41일 raw -> INSUFFICIENT_DATA 및 RAW_NOT_PROMOTABLE
  const raw41 = evaluatePromotionGuard({
    ...passingBase,
    datasetKind: 'observed_daily_raw',
    tradingDays: 41,
    trainDays: 30,
    holdoutDays: 11,
  });
  assert.equal(raw41.eligible, false);
  assert.ok(raw41.reasons.includes('INSUFFICIENT_DATA'));
  assert.ok(raw41.reasons.includes('RAW_NOT_PROMOTABLE'));

  // 251일 adjusted -> INSUFFICIENT_DATA
  const adj251 = evaluatePromotionGuard({
    ...passingBase,
    tradingDays: 251,
    trainDays: 200,
    holdoutDays: 51,
  });
  assert.equal(adj251.eligible, false);
  assert.ok(adj251.reasons.includes('INSUFFICIENT_DATA'));

  // 400일 adjusted -> INSUFFICIENT_FOR_PROMOTION
  const adj400 = evaluatePromotionGuard({
    ...passingBase,
    tradingDays: 400,
    trainDays: 300,
    holdoutDays: 100,
  });
  assert.equal(adj400.eligible, false);
  assert.ok(adj400.reasons.includes('INSUFFICIENT_FOR_PROMOTION'));

  // 800일 adjusted라도 학습<630 또는 홀드아웃<126이면 INSUFFICIENT_FOR_PROMOTION
  assert.ok(
    evaluatePromotionGuard({ ...passingBase, trainDays: 629, holdoutDays: 171 }).reasons.includes(
      'INSUFFICIENT_FOR_PROMOTION',
    ),
  );
  assert.ok(
    evaluatePromotionGuard({ ...passingBase, trainDays: 675, holdoutDays: 125 }).reasons.includes(
      'INSUFFICIENT_FOR_PROMOTION',
    ),
  );

  // 800일 synthetic_regime_benchmark -> SYNTHETIC_NOT_PROMOTABLE
  const synth800 = evaluatePromotionGuard({
    ...passingBase,
    datasetKind: 'synthetic_regime_benchmark',
  });
  assert.equal(synth800.eligible, false);
  assert.ok(synth800.reasons.includes('SYNTHETIC_NOT_PROMOTABLE'));

  // 800일 raw -> RAW_NOT_PROMOTABLE
  const raw800 = evaluatePromotionGuard({
    ...passingBase,
    datasetKind: 'observed_daily_raw',
  });
  assert.equal(raw800.eligible, false);
  assert.ok(raw800.reasons.includes('RAW_NOT_PROMOTABLE'));

  // 800일 demo_sine_fixture -> DEMO_FIXTURE_NOT_PROMOTABLE
  const demo800 = evaluatePromotionGuard({
    ...passingBase,
    datasetKind: 'demo_sine_fixture',
  });
  assert.equal(demo800.eligible, false);
  assert.ok(demo800.reasons.includes('DEMO_FIXTURE_NOT_PROMOTABLE'));

  // riskHalted: true -> HALTED_BLOCKED
  const halted = evaluatePromotionGuard({ ...passingBase, riskHalted: true });
  assert.equal(halted.eligible, false);
  assert.ok(halted.reasons.includes('HALTED_BLOCKED'));

  // rawExecutionCheckPassed: false -> MISSING_RAW_EXECUTION_BASIS
  const noRawCheck = evaluatePromotionGuard({ ...passingBase, rawExecutionCheckPassed: false });
  assert.equal(noRawCheck.eligible, false);
  assert.ok(noRawCheck.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // dsrBudget은 높지만 dsrCumulative가 0.95 미만이면 차단
  const lowCumDsr = evaluatePromotionGuard({ ...passingBase, dsrBudget: 0.99, dsrCumulative: 0.94 });
  assert.equal(lowCumDsr.eligible, false);
  assert.ok(lowCumDsr.reasons.includes('LOW_DSR_CUMULATIVE'));

  // OOS 양(+) 폴드 비율 < 0.60 및 비용×2 스트레스 <= 0 차단
  assert.ok(
    evaluatePromotionGuard({ ...passingBase, oosPositiveFoldRatio: 0.59 }).reasons.includes(
      'LOW_OOS_POSITIVE_FOLD_RATIO',
    ),
  );
  assert.ok(
    evaluatePromotionGuard({ ...passingBase, stress2xExpectedReturnPct: 0 }).reasons.includes(
      'FAILED_2X_COST_STRESS',
    ),
  );
});
