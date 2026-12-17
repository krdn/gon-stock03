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
  DEFAULT_FRICTION_CONFIG,
  GUARDRAIL_KINDS,
  adxDmiSeries,
  alignDatedReturnSeries,
  atrSeries,
  bollingerSeries,
  buildEnsembleGenome,
  buildExpandingPurgedWalkForward,
  calcCommission,
  calcSellTax,
  canonicalizeGenome,
  comparePairedReturnSeries,
  computeDeflatedSharpeRatio,
  computeExpectedMaxSharpe,
  computeFillPriceAndCost,
  computeFrictionVersion,
  computeGenomeId,
  computeProbabilisticSharpeRatio,
  computeUniverseDatasetSha,
  countIndependentRoundTrips,
  createHoldoutBenchmarkUniverse,
  createSeededRng,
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
  isFrictionRelaxed,
  isPriceLimitBlocked,
  keltnerSeries,
  krxTickSize,
  macdSeries,
  normalCdf,
  normalInvCdf,
  pairedMultiAssetBootstrapSample,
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
  verifyRawExecutionEvidence,
  verifySpotLedgerInvariants,
  zscoreSeries,
  type AdaptiveGuardrailRule,
  type Bar,
  type DatasetKind,
  type ExecutionTradeRef,
  type GuardrailKind,
  type RawExecutionEvidence,
  type SimulationResult,
  type StrategyGenomeV1,
  type TradeRecord,
  type UniverseSeries,
} from '../shared/quant/index.ts';

/** 게놈을 일부 수정한 뒤 내용 주소 id를 재계산하는 테스트 헬퍼. */
function patchGenome(
  base: StrategyGenomeV1,
  patch: Partial<Omit<StrategyGenomeV1, 'id'>>,
): StrategyGenomeV1 {
  const draft = { ...base, ...patch };
  return { ...draft, id: computeGenomeId(draft) };
}

/** PromotionGuard 통과용 표준 KRX 원가격/조정계수 검증 증거(최소 10건 고유 표본) 생성 헬퍼. */
function makeValidRawExecutionEvidence(count = 10): RawExecutionEvidence {
  const samples = Array.from({ length: count }, (_, idx) => {
    const isEtf = idx % 3 === 2;
    const side: 'buy' | 'sell' = idx % 2 === 0 ? 'buy' : 'sell';
    const rawPrice = isEtf ? 36_400 + idx * 5 : 75_000 + idx * 100;
    const prevRawClose = isEtf ? 36_200 + idx * 5 : 74_800 + idx * 100;
    const qty = 10 + idx;
    return {
      date: `202406${String(3 + idx).padStart(2, '0')}`,
      code: isEtf ? '069500' : '005930',
      side,
      isEtf,
      rawPrice,
      adjustedPrice: rawPrice,
      adjustmentFactor: 1,
      prevRawClose,
      qty,
      reportedSellTax: side === 'sell' ? calcSellTax(rawPrice * qty, isEtf) : 0,
    };
  });
  return {
    sourceId: 'kis-adjusted-vs-raw-check-v1',
    samples,
  };
}

/**
 * PromotionGuard 정상 통과용 일관된 evalTrades · evalTradeCount · rawExecutionEvidence 픽스처 생성 헬퍼.
 * 정확히 roundTrips회의 독립 왕복(0 → qty → 0)과 정확히 distinctDays개의 비감소 고유 거래일을 생성하고,
 * 첫 sampleCount건과 1:1 실대조 일치하는 KRX 원주가 표본을 함께 반환한다.
 */
function makeConsistentPromotionExecutionFixture(
  roundTrips: number,
  distinctDays: number,
  sampleCount = 10,
): {
  evalTrades: ExecutionTradeRef[];
  evalTradeCount: number;
  rawExecutionEvidence: RawExecutionEvidence;
} {
  const dates: string[] = [];
  const cursor = new Date(Date.UTC(2024, 0, 2));
  while (dates.length < distinctDays) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      const y = cursor.getUTCFullYear();
      const m = String(cursor.getUTCMonth() + 1).padStart(2, '0');
      const d = String(cursor.getUTCDate()).padStart(2, '0');
      dates.push(`${y}${m}${d}`);
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const rawActions: { code: string; side: 'buy' | 'sell'; qty: number }[] = [];
  const extraSplitBuys = Math.max(0, distinctDays - roundTrips * 2);
  for (let ep = 0; ep < roundTrips; ep++) {
    const code = ep % 3 === 2 ? '069500' : ep % 2 === 0 ? '005930' : '000660';
    const baseQty = 10 + (ep % 5);
    if (ep === roundTrips - 1 && extraSplitBuys > 0) {
      rawActions.push({ code, side: 'buy', qty: baseQty });
      for (let s = 0; s < extraSplitBuys; s++) {
        rawActions.push({ code, side: 'buy', qty: 1 });
      }
      rawActions.push({ code, side: 'sell', qty: baseQty + extraSplitBuys });
    } else {
      rawActions.push({ code, side: 'buy', qty: baseQty });
      rawActions.push({ code, side: 'sell', qty: baseQty });
    }
  }

  const totalTrades = rawActions.length;
  const evalTrades: ExecutionTradeRef[] = rawActions.map((act, idx) => {
    const dateIdx = Math.floor((idx * distinctDays) / totalTrades);
    return {
      date: dates[dateIdx],
      code: act.code,
      side: act.side,
      qty: act.qty,
      bar: dateIdx,
    };
  });

  const actualSamples = Math.min(sampleCount, evalTrades.length);
  const samples = Array.from({ length: actualSamples }, (_, idx) => {
    const tr = evalTrades[idx];
    const isEtf = tr.code === '069500';
    const rawPrice = isEtf ? 36_400 + idx * 5 : 75_000 + idx * 100;
    const prevRawClose = isEtf ? 36_200 + idx * 5 : 74_800 + idx * 100;
    const qty = tr.qty;
    return {
      date: tr.date,
      code: tr.code,
      side: tr.side,
      isEtf,
      rawPrice,
      adjustedPrice: rawPrice,
      adjustmentFactor: 1,
      prevRawClose,
      qty,
      reportedSellTax: tr.side === 'sell' ? calcSellTax(rawPrice * qty, isEtf) : 0,
    };
  });

  return {
    evalTrades,
    evalTradeCount: evalTrades.length,
    rawExecutionEvidence: {
      sourceId: 'kis-adjusted-vs-raw-check-v1',
      samples,
    },
  };
}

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

  // 워밍업 이후 다수 인덱스 전구간 수치 패리티 검증(Opus m9)
  const checkIndices: number[] = [];
  for (let idx = 40; idx < bars.length; idx += 7) {
    checkIndices.push(idx);
  }
  const last = bars.length - 1;
  if (!checkIndices.includes(last)) checkIndices.push(last);

  for (const idx of checkIndices) {
    const subBars = bars.slice(0, idx + 1);
    const subCloses = closes.slice(0, idx + 1);

    assert.ok(Math.abs(sma20[idx] - sma(subCloses, 20)) < 1e-8, `sma20[${idx}] 패리티`);
    assert.ok(Math.abs(ema12[idx] - ema(subCloses, 12)) < 1e-8, `ema12[${idx}] 패리티`);
    assert.ok(Math.abs(rsi14[idx] - rsi(subCloses, 14)) < 1e-8, `rsi14[${idx}] 패리티`);
    assert.ok(Math.abs(atr14[idx] - atr(subBars, 14)) < 1e-8, `atr14[${idx}] 패리티`);

    const legBb = bollinger(subCloses, 20, 2);
    assert.ok(Math.abs(bb20.mid[idx] - legBb.mid) < 1e-8, `bb20.mid[${idx}] 패리티`);
    assert.ok(Math.abs(bb20.upper[idx] - legBb.upper) < 1e-8, `bb20.upper[${idx}] 패리티`);
    assert.ok(Math.abs(bb20.lower[idx] - legBb.lower) < 1e-8, `bb20.lower[${idx}] 패리티`);

    const legMacd = macd(subCloses, 12, 26, 9);
    assert.ok(Math.abs(macdRes.line[idx] - legMacd.value) < 1e-8, `macd.line[${idx}] 패리티`);
    assert.ok(Math.abs(macdRes.hist[idx] - legMacd.hist) < 1e-8, `macd.hist[${idx}] 패리티`);
    assert.ok(Math.abs(macdRes.hist[idx - 1] - legMacd.prevHist) < 1e-8, `macd.prevHist[${idx}] 패리티`);

    const legDmi = dmi(subBars, 14);
    assert.ok(Math.abs(dmi14.plusDI[idx] - legDmi.plusDI) < 1e-8, `plusDI[${idx}] 패리티`);
    assert.ok(Math.abs(dmi14.minusDI[idx] - legDmi.minusDI) < 1e-8, `minusDI[${idx}] 패리티`);
    assert.ok(Math.abs(dmi14.adx[idx] - legDmi.adx) < 1e-8, `adx[${idx}] 패리티`);
    assert.ok(Math.abs(dmi14.adx[idx - 1] - legDmi.prev.adx) < 1e-8, `prevAdx[${idx}] 패리티`);
  }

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

test('레거시 server/engine.ts backtestRules · backtestPortfolio 매도 증권거래세(주식 0.20% · ETF 0%) SSOT 패리티 검증', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'legacy-engine-parity-v1',
    tradingDays: 320,
    startDate: '20220103',
  });
  const stockAsset = synth.assets[0]; // isEtf: false
  const etfAsset = synth.assets[7]; // isEtf: true
  const bars = stockAsset.bars;
  const opens = bars.map((b) => b.open);
  const etfBars = etfAsset.bars;
  const etfOpens = etfBars.map((b) => b.open);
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

  const flatWithSellTaxFriction = {
    commissionBps: feeBps, halfSpreadBps: slippageBps, etfHalfSpreadBps: slippageBps,
    impactCoeff: 0, applyTickRounding: false, applySellTax: true, applyPriceLimits: false, maxAdvParticipation: 0,
  } as const;

  for (const item of cases) {
    // 1) 주식(isEtf=false): backtestRules가 B군 매도세 0.20%(applySellTax: true)와 완전 일치한다.
    const legacy = backtestRules([...bars], opens, { code: stockAsset.code, capital, feeBps, slippageBps, rule: item.rule, overlay: item.overlay }, 'daily');
    const genome = fromLegacyStrategy({ code: stockAsset.code, rule: item.rule, overlay: item.overlay });
    const quantWithTax = simulateStrategy(wrapSingleUniverse(stockAsset.code, bars, false), genome, {
      initialCapital: capital, friction: flatWithSellTaxFriction,
    });

    assert.equal(quantWithTax.trades.length, legacy.trades.length, `${item.name}: 거래 건수 불일치`);
    for (let i = 0; i < legacy.trades.length; i++) {
      assert.equal(quantWithTax.trades[i].bar, legacy.trades[i].bar, `${item.name} #${i}: 체결 봉 불일치`);
      assert.equal(quantWithTax.trades[i].side, legacy.trades[i].side, `${item.name} #${i}: 매매 방향 불일치`);
      assert.equal(quantWithTax.trades[i].qty, legacy.trades[i].qty, `${item.name} #${i}: 수량 불일치`);
      assert.ok(Math.abs(quantWithTax.trades[i].fillPrice - legacy.trades[i].price) < 1e-6, `${item.name} #${i}: 체결가 불일치`);
      assert.equal(quantWithTax.trades[i].cost.commission + quantWithTax.trades[i].cost.tax, legacy.trades[i].fee, `${item.name} #${i}: 수수료+매도세 불일치`);
    }
    assert.ok(Math.abs(quantWithTax.finalEquity - legacy.finalEquity) < 1e-4, `${item.name}: 최종 자본 불일치`);

    // 2) ETF(isEtf=true): 매도세 면제(0%)이므로 parityMode(세금 0)와 완전 일치한다.
    const legacyEtf = backtestRules([...etfBars], etfOpens, { code: etfAsset.code, capital, feeBps, slippageBps, rule: item.rule, overlay: item.overlay }, 'daily');
    const etfItemGenome = fromLegacyStrategy({ code: etfAsset.code, rule: item.rule, overlay: item.overlay });
    const quantEtfParity = simulateStrategy(wrapSingleUniverse(etfAsset.code, etfBars, true), etfItemGenome, {
      initialCapital: capital, parityMode: true, parityFeeBps: feeBps, paritySlippageBps: slippageBps,
    });
    assert.equal(quantEtfParity.trades.length, legacyEtf.trades.length, `${item.name} (ETF): 거래 건수 불일치`);
    assert.ok(Math.abs(quantEtfParity.finalEquity - legacyEtf.finalEquity) < 1e-4, `${item.name} (ETF): 최종 자본 불일치`);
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

  // DEMO 종가 체결(parityExecution: 'close') 패리티 검증(ETF 면세 0% 패리티 + 주식 0.20% 매도세 차감)
  const demoLegacyEtf = backtestRules([...etfBars], etfBars.map((b) => b.close), { code: etfAsset.code, capital, feeBps, slippageBps, rule: maRule }, 'demo');
  const demoQuantEtf = simulateStrategy(wrapSingleUniverse(etfAsset.code, etfBars, true), etfGenome, {
    initialCapital: capital, parityMode: true, parityFeeBps: feeBps, paritySlippageBps: slippageBps, parityExecution: 'close',
  });
  assert.equal(demoQuantEtf.trades.length, demoLegacyEtf.trades.length);
  assert.ok(Math.abs(demoQuantEtf.finalEquity - demoLegacyEtf.finalEquity) < 1e-4);

  const demoLegacyStock = backtestRules([...bars], bars.map((b) => b.close), { code: stockAsset.code, capital, feeBps, slippageBps, rule: maRule }, 'demo');
  const demoQuantStockTaxFree = simulateStrategy(wrapSingleUniverse(stockAsset.code, bars, false), stockGenome, {
    initialCapital: capital, parityMode: true, parityFeeBps: feeBps, paritySlippageBps: slippageBps, parityExecution: 'close',
  });
  assert.ok(demoLegacyStock.finalEquity < demoQuantStockTaxFree.finalEquity);

  // 다종목 자산배분 5종(server/portfolio-engine.ts backtestPortfolio) 주식 0.20% · ETF 0% 매도세 패리티 + 양방향 프로젝션 검증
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
      friction: flatWithSellTaxFriction,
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
  const p1Genome = patchGenome(base, {
    family: 'p1_alpha',
    signal: { kind: 'ts_momentum', lookbackDays: 60, skipDays: 5, volLookback: 20, targetAnnualVolPct: 18, threshold: 0.02 },
    sizing: { kind: 'all_in' },
    risk: { unconstrained: true, rules: [] },
  });
  assert.equal(validateStrategyGenome(p1Genome).ok, true);
  const p1Proj = toLegacyProjection(p1Genome);
  assert.equal(p1Proj.compatible, false);
  if (!p1Proj.compatible) assert.equal(p1Proj.reason, 'research_only');

  const multiGuardrailProj = toLegacyProjection(
    patchGenome(base, {
      risk: {
        unconstrained: false,
        rules: [
          { kind: 'stop_pct', params: { pct: 5 }, provenance: { origin: 'induced' } },
          { kind: 'time_stop', params: { maxBars: 15 }, provenance: { origin: 'induced' } },
        ],
      },
    }),
  );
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
  const baseSingleLookahead = fromLegacyStrategy({
    code: primaryCode,
    rule: STRATEGY_CATALOG.ma_crossover.presets.basic,
  });
  const baseEnsembleLookahead = buildEnsembleGenome({
    codes: [primaryCode],
    threshold: 0.25,
    members: [
      { id: 'm1', weight: 0.5, signal: STRATEGY_CATALOG.ma_crossover.presets.aggressive },
      { id: 'm2', weight: 0.5, signal: { kind: 'ibs_reversion', entryIbs: 0.25, exitIbs: 0.7, trendMaPeriod: 40, maxHoldDays: 7 } },
    ],
  });
  const testGenomes: StrategyGenomeV1[] = [
    baseSingleLookahead,
    fromLegacyStrategy({ code: primaryCode, rule: STRATEGY_CATALOG.donchian_breakout.presets.aggressive }),
    patchGenome(baseSingleLookahead, {
      family: 'p1_alpha',
      signal: { kind: 'ts_momentum', lookbackDays: 40, skipDays: 5, volLookback: 20, targetAnnualVolPct: 20, threshold: 0.01 },
    }),
    patchGenome(baseSingleLookahead, {
      family: 'p1_alpha',
      signal: { kind: 'zscore_reversion', lookback: 20, entryZ: 1.5, exitZ: 0.2, trendMaPeriod: 50, stopZ: 3.5 },
    }),
    patchGenome(baseSingleLookahead, {
      family: 'p1_alpha',
      signal: { kind: 'ibs_reversion', entryIbs: 0.2, exitIbs: 0.75, trendMaPeriod: 50, maxHoldDays: 7 },
    }),
    patchGenome(baseEnsembleLookahead, {
      signal: {
        kind: 'ensemble',
        threshold: 0.25,
        members: [
          { id: 'm1', weight: 0.5, signal: STRATEGY_CATALOG.ma_crossover.presets.aggressive },
          { id: 'm2', weight: 0.5, signal: { kind: 'ibs_reversion', entryIbs: 0.25, exitIbs: 0.7, trendMaPeriod: 40, maxHoldDays: 7 } },
        ],
        regimeWeighting: { enabled: true, trendMaPeriod: 50, volLookback: 20, volThresholdAnnualPct: 25 },
      },
    }),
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
    const g = patchGenome(
      fromLegacyStrategy({ code, rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive }),
      { sizing },
    );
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
    patchGenome(baseSingle, { risk: { unconstrained: true, rules: all15Rules.slice(0, 5) } }),
    { initialCapital: 10_000_000 },
  );
  assert.equal(bypassRes.guardrailTriggers.length, 0);

  // unconstrained: false이면 15종 가드레일이 모두 유효 검증 및 정상 실행되어야 함(8개 상한 분할)
  const batchA = patchGenome(baseSingle, { risk: { unconstrained: false, rules: all15Rules.slice(0, 8) } });
  const batchB = patchGenome(baseSingle, { risk: { unconstrained: false, rules: all15Rules.slice(8, 15) } });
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
  const stdFrictionConfig = { ...DEFAULT_FRICTION_CONFIG };
  const stdFrictionVersion = computeFrictionVersion(stdFrictionConfig);
  const allDates = Array.from({ length: 120 }, (_, i) => `2024${String(i + 1).padStart(4, '0')}`);
  const baseSim: SimulationResult = {
    genomeId: 'test-genome',
    datasetKind: 'synthetic_regime_benchmark',
    frictionVersion: stdFrictionVersion,
    frictionConfig: stdFrictionConfig,
    initialCapital: 10_000_000,
    finalEquity: 10_800_000,
    warmupBars: 20,
    evalStartIndex: 20,
    dates: allDates,
    evalDates: allDates.slice(20),
    equityCurve: Array.from({ length: 120 }, (_, i) => 10_000_000 + i * 6_000),
    dailyReturns: Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? 0.002 : -0.0005)),
    exposureSeries: Array.from({ length: 100 }, () => 0.4),
    trades: [],
    episodePnls: [],
    guardrailTriggers: [],
    blockedByPriceLimit: 0,
    cappedByAdvParticipation: 0,
    totalCommission: 0,
    totalTax: 0,
    totalSlippage: 0,
    totalCost: 0,
    evalTotalCommission: 0,
    evalTotalTax: 0,
    evalTotalSlippage: 0,
    evalTotalCost: 0,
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
  const makeTrade = (bar: number, side: 'buy' | 'sell', qty: number, posAfter: number): TradeRecord => {
    const fillPrice = side === 'sell' ? 10_120 : 10_000;
    const referencePrice = side === 'sell' ? 10_125 : 9_995;
    return {
      bar,
      date: `202402${String(bar).padStart(2, '0')}`,
      signalDate: `202402${String(bar - 1).padStart(2, '0')}`,
      code: '900001',
      side,
      qty,
      referencePrice,
      fillPrice,
      notional: qty * fillPrice,
      cost: {
        commission: 10,
        tax: 0,
        slippage: 5 * qty,
        totalCost: 10 + 5 * qty,
        impactBps: 0,
        spreadBps: 5,
        frictionVersion: stdFrictionVersion,
      },
      reason: 'split-test',
      positionAfter: posAfter,
      ...(side === 'sell' ? { realizedPnl: 100 * qty } : {}),
    };
  };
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
    evalTotalCommission: 80,
    evalTotalSlippage: 40,
    evalTotalCost: 120,
  });
  assertAllSixZero(splitEval);
  assert.ok(splitEval.gateFailures.includes('MIN_ROUND_TRIPS'));

  // 3) 먼지노출 치팅(독립 왕복 5회이나 시간가중 노출 0.005)
  const dustTrades: TradeRecord[] = [];
  for (let k = 0; k < 5; k++) {
    dustTrades.push(makeTrade(21 + k * 4, 'buy', 1, 1));
    dustTrades.push(makeTrade(22 + k * 4, 'sell', 1, 0));
  }
  const dustCostFields = {
    trades: dustTrades,
    totalCommission: 100,
    totalSlippage: 50,
    totalCost: 150,
    evalTotalCommission: 100,
    evalTotalSlippage: 50,
    evalTotalCost: 150,
  };
  const dustEval = evaluateSimulation({
    ...baseSim,
    exposureSeries: Array.from({ length: 100 }, () => 0.005),
    ...dustCostFields,
  });
  assertAllSixZero(dustEval);
  assert.ok(dustEval.gateFailures.includes('MIN_EXPOSURE'));

  // 4) 파산(ruinBreached) 및 비유한 수(NaN) 치명 게이트 실패 시 6키 모두 0
  const ruinEval = evaluateSimulation({
    ...baseSim,
    ruinBreached: true,
    finalEquity: 2_000_000,
    ...dustCostFields,
  });
  assertAllSixZero(ruinEval);
  assert.ok(ruinEval.gateFailures.includes('RUIN_BREACHED'));

  const nanEval = evaluateSimulation({
    ...baseSim,
    dailyReturns: [Number.NaN, ...baseSim.dailyReturns.slice(1)],
    ...dustCostFields,
  });
  assertAllSixZero(nanEval);
  assert.ok(nanEval.gateFailures.includes('NON_FINITE_VALUE'));

  // 5) Hard Gate 전부 통과 시 totalScore === deterministicScore === round(100 * weightedSum, 4)
  const validEval = evaluateSimulation(
    {
      ...baseSim,
      ...dustCostFields,
    },
    { nBudget: 2, nCumulative: 5, stressExpectedReturnPct: 3.5, oosPositiveFoldRatio: 0.8 },
  );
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

  // 5) Failure-Driven Guardrail Induction + 3분할 + Leave-One-Out Ablation + 미접촉 Holdout U/H/E 검증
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
  assert.equal(induction.status, 'ok');
  if (induction.status === 'ok') {
    assert.ok(induction.trialsConsumed > 0);
    assert.ok(induction.datasetSha.length === 64);
    assert.ok(induction.oosFoldsUsed >= 1);
    assert.ok(induction.splitBoundaries.trainEnd < induction.splitBoundaries.selectionOosStart);
    assert.ok(induction.splitBoundaries.selectionOosEnd <= induction.splitBoundaries.holdoutStart);
    assert.equal(induction.ablationReport.arms.U.unconstrained, true);
    assert.equal(induction.ablationReport.arms.H.unconstrained, false);
    // 최종 U/H/E 평가는 오직 미접촉 [holdoutStart, holdoutEnd) 구간에서만 실행
    assert.deepEqual(
      induction.ablationReport.arms.U.simulation.evalDates,
      trainA.dates.slice(induction.splitBoundaries.holdoutStart, induction.splitBoundaries.holdoutEnd),
    );
    if (induction.unconstrainedWinner) {
      assert.equal(induction.adoptedPolicy.unconstrained, true);
      assert.equal(induction.adoptedPolicy.rules.length, 0);
    } else {
      assert.equal(induction.adoptedPolicy.unconstrained, false);
      assert.ok(induction.adoptedPolicy.rules.length >= 1);
      for (const rule of induction.adoptedPolicy.rules) {
        assert.ok(rule.provenance.evidence !== undefined, '채택 규칙에는 통계 근거 원장이 기록되어야 합니다.');
        assert.equal(rule.provenance.origin, 'ablated_survivor');
        assert.equal(rule.provenance.evidence!.split, 'selection_oos');
        assert.equal(rule.provenance.evidence!.datasetSha, induction.datasetSha);
      }
    }
  }
});

test('PromotionGuard 전 경계값 테스트(41일 raw · 251일/400일/800일 adjusted · synthetic · raw · halted · 구조화된 원주가 근거 · DSR 이중 집계)', () => {
  const passingBase = {
    datasetKind: 'observed_daily_adjusted' as const,
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    ...makeConsistentPromotionExecutionFixture(25, 40, 10),
    forwardExecutionVerification: {
      passed: true,
      source: 'kis_vts_broker_executions' as const,
      verifiedExecutions: 10,
      requiredExecutions: 10,
      brokerMatchedCount: 10,
      forwardPaperSettlementCount: 0,
      forwardPaperChainValid: false,
      failures: [],
    },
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
  assert.equal(ok.rawExecutionVerification.passed, true);
  assert.equal(ok.nBudget, 12);
  assert.equal(ok.nCumulative, 48);

  // 41일 raw -> primaryReason === INSUFFICIENT_DATA 최우선, reasons에 RAW_NOT_PROMOTABLE 병기
  const raw41 = evaluatePromotionGuard({
    ...passingBase,
    datasetKind: 'observed_daily_raw',
    tradingDays: 41,
    trainDays: 30,
    holdoutDays: 11,
  });
  assert.equal(raw41.eligible, false);
  assert.equal(raw41.primaryReason, 'INSUFFICIENT_DATA');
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


// ============================================================================
// 1차 양대 적대적 교차 감사(Opus 5.5 × Astra 6.2) 통합 보완 16개 항목 전 반례 회귀 테스트
// ============================================================================

test('[회귀 #1 Astra B1] induceGuardrails는 trainEnd < warmup + 최소 학습 봉일 때 학습 창을 OOS로 확장하지 않고 INSUFFICIENT_DATA를 반환한다', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'b1-no-oos-leak',
    tradingDays: 200,
    startDate: '20230102',
  });
  // ma_crossover(5, 20)의 warmup === 21
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
  });
  // minTrainBars=15, purgeBars=5 -> folds[0].trainEnd === 10 < warmup(21) + 20 = 41
  const res = induceGuardrails(synth, genome, {
    initialCapital: 10_000_000,
    minTrainBars: 15,
    testBars: 30,
    purgeBars: 5,
    embargoBars: 2,
    holdoutBars: 40,
    bootstrapB: 40,
    maxTrials: 12,
  });

  assert.equal(res.status, 'INSUFFICIENT_DATA');
  assert.equal(res.splitBoundaries.trainEnd, 10);
  assert.ok(res.splitBoundaries.trainEnd < res.splitBoundaries.selectionOosStart);
  assert.equal(res.trialsConsumed, 0);
  assert.equal(res.candidateRulesTested, 0);
  assert.equal(res.unconstrainedWinner, true);
  assert.equal(res.ablationReport, null);
  assert.equal(res.autopsy, null);
});

test('[회귀 #2 Astra B2 + Opus M5/m1/m2] PromotionGuard 완전 Fail-Closed: 미지원 datasetKind · riskHalted 비명시 · 분할일수 불일치 · 단순 boolean 우회 차단', () => {
  const validBase = {
    datasetKind: 'observed_daily_adjusted' as const,
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    ...makeConsistentPromotionExecutionFixture(20, 30, 10),
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.97,
    nBudget: 10,
    nCumulative: 30,
    oosPositiveFoldRatio: 0.75,
    independentRoundTrips: 20,
    distinctTradeDays: 30,
    timeWeightedExposure: 0.4,
    stress2xExpectedReturnPct: 3.5,
  };

  // 1) 알 수 없는 datasetKind 문자열 -> UNSUPPORTED_DATASET_KIND
  const unknownKind = evaluatePromotionGuard({
    ...validBase,
    datasetKind: 'custom_unverified_feed' as unknown as DatasetKind,
  });
  assert.equal(unknownKind.eligible, false);
  assert.ok(unknownKind.reasons.includes('UNSUPPORTED_DATASET_KIND'));

  // 2) riskHalted가 undefined 또는 null -> HALTED_BLOCKED (riskHalted !== false)
  const haltedUndef = evaluatePromotionGuard({
    ...validBase,
    riskHalted: undefined as unknown as boolean,
  });
  assert.equal(haltedUndef.eligible, false);
  assert.ok(haltedUndef.reasons.includes('HALTED_BLOCKED'));

  const haltedNull = evaluatePromotionGuard({
    ...validBase,
    riskHalted: null as unknown as boolean,
  });
  assert.equal(haltedNull.eligible, false);
  assert.ok(haltedNull.reasons.includes('HALTED_BLOCKED'));

  // 3) trainDays + holdoutDays > tradingDays, 소수, 음수 -> INVALID_SPLIT_COUNTS
  const sumExceeds = evaluatePromotionGuard({
    ...validBase,
    tradingDays: 800,
    trainDays: 700,
    holdoutDays: 200,
  });
  assert.equal(sumExceeds.eligible, false);
  assert.ok(sumExceeds.reasons.includes('INVALID_SPLIT_COUNTS'));

  const nonIntSplit = evaluatePromotionGuard({
    ...validBase,
    trainDays: 650.5,
  });
  assert.equal(nonIntSplit.eligible, false);
  assert.ok(nonIntSplit.reasons.includes('INVALID_SPLIT_COUNTS'));

  const negativeHoldout = evaluatePromotionGuard({
    ...validBase,
    holdoutDays: -5,
  });
  assert.equal(negativeHoldout.eligible, false);
  assert.ok(negativeHoldout.reasons.includes('INVALID_SPLIT_COUNTS'));

  // 4) 단순 boolean rawExecutionCheckPassed: true만 있고 rawExecutionEvidence 없으면 우회 불가
  const boolBypass = evaluatePromotionGuard({
    ...validBase,
    rawExecutionEvidence: undefined,
    rawExecutionCheckPassed: true,
  });
  assert.equal(boolBypass.eligible, false);
  assert.ok(boolBypass.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  assert.equal(boolBypass.rawExecutionVerification.passed, false);

  // 5) rawExecutionEvidence의 KRX 호가 위반(50,007원은 50원 호가단위 위반) -> 거부
  const badTickEv = evaluatePromotionGuard({
    ...validBase,
    rawExecutionEvidence: {
      samples: [
        {
          date: '20240603',
          code: '005930',
          side: 'buy',
          isEtf: false,
          rawPrice: 50_007,
          adjustedPrice: 50_007,
          adjustmentFactor: 1,
          prevRawClose: 50_000,
          qty: 10,
          reportedSellTax: 0,
        },
      ],
    },
  });
  assert.equal(badTickEv.eligible, false);
  assert.ok(badTickEv.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 6) rawExecutionEvidence의 ±30% 상한가 초과(+32%) 및 매도세 오기입 -> 거부
  const badLimitAndTax = evaluatePromotionGuard({
    ...validBase,
    rawExecutionEvidence: {
      samples: [
        {
          date: '20240603',
          code: '005930',
          side: 'sell',
          isEtf: false,
          rawPrice: 66_000,
          adjustedPrice: 66_000,
          adjustmentFactor: 1,
          prevRawClose: 50_000, // +32%
          qty: 10,
          reportedSellTax: 0, // 주식 매도세 누락
        },
      ],
    },
  });
  assert.equal(badLimitAndTax.eligible, false);
  assert.ok(badLimitAndTax.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  assert.ok(badLimitAndTax.rawExecutionVerification.failures.length >= 2);

  // 7) 41일 observed_daily_raw -> primaryReason === 'INSUFFICIENT_DATA' 우선순위
  const raw41 = evaluatePromotionGuard({
    ...validBase,
    datasetKind: 'observed_daily_raw',
    tradingDays: 41,
    trainDays: 30,
    holdoutDays: 11,
  });
  assert.equal(raw41.primaryReason, 'INSUFFICIENT_DATA');
  assert.ok(raw41.reasons.includes('RAW_NOT_PROMOTABLE'));
});

test('[회귀 #3 Astra B3 + Opus m5] 시뮬레이터 날짜 정렬 검증 + 비동어반복 현금 보존식 + INVARIANT_VIOLATION 도달 가능성', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'b3-date-alignment',
    tradingDays: 80,
    startDate: '20230102',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
  });

  // 1) 역순 날짜 -> 명시적 Error
  const reversedDatesUniverse: UniverseSeries = {
    ...synth,
    dates: [synth.dates[1], synth.dates[0], ...synth.dates.slice(2)],
  };
  assert.throws(
    () => simulateStrategy(reversedDatesUniverse, genome, { initialCapital: 10_000_000 }),
    /엄격 오름차순|날짜/,
  );

  // 2) 중복 날짜 -> 명시적 Error
  const dupDates = [...synth.dates];
  dupDates[10] = dupDates[9];
  const dupUniverse: UniverseSeries = {
    ...synth,
    dates: dupDates,
    assets: synth.assets.map((a) => ({
      ...a,
      bars: a.bars.map((b, i) => (i === 10 ? { ...b, date: dupDates[10] } : b)),
    })),
  };
  assert.throws(
    () => simulateStrategy(dupUniverse, genome, { initialCapital: 10_000_000 }),
    /엄격 오름차순|날짜/,
  );

  // 3) 멀티종목 날짜 격자 불일치(다른 날 봉) -> 명시적 Error
  const misalignedUniverse: UniverseSeries = {
    ...synth,
    assets: synth.assets.map((a, idx) =>
      idx === 1
        ? {
            ...a,
            bars: a.bars.map((b, i) => (i === 30 ? { ...b, date: '20991231' } : b)),
          }
        : a,
    ),
  };
  assert.throws(
    () => simulateStrategy(misalignedUniverse, genome, { initialCapital: 10_000_000 }),
    /불일치|오름차순/,
  );

  // 4) 비동어반복 현금 보존식 검산기(verifySpotLedgerInvariants) 위반 탐지
  const brokenBuyCash = verifySpotLedgerInvariants({
    cash: 9_000_000, // 실제론 9_000_000이 아니라 8_999_850이어야 함
    shadowCash: 8_999_850,
    prevCash: 10_000_000,
    side: 'buy',
    qty: 100,
    prevHoldingQty: 0,
    fillPrice: 10_000,
    notional: 1_000_000,
    commission: 150,
    tax: 0,
    positions: new Map([['900001', { code: '900001', qty: 100, avgPrice: 10_000 }]]),
    shadowPositions: new Map([['900001', 100]]),
    markPrices: new Map([['900001', 10_000]]),
    equity: 10_000_000,
  });
  assert.equal(brokenBuyCash.ok, false);

  const brokenSellCash = verifySpotLedgerInvariants({
    cash: 10_000_000, // 세금·수수료 미차감 오류
    shadowCash: 10_000_000,
    prevCash: 9_000_000,
    side: 'sell',
    qty: 100,
    prevHoldingQty: 100,
    fillPrice: 10_000,
    notional: 1_000_000,
    commission: 150,
    tax: 2_000,
    positions: new Map([['900001', { code: '900001', qty: 0, avgPrice: 0 }]]),
    shadowPositions: new Map([['900001', 0]]),
    markPrices: new Map([['900001', 10_000]]),
    equity: 10_000_000,
  });
  assert.equal(brokenSellCash.ok, false);
  assert.match(brokenSellCash.reason ?? '', /매도 현금 보존식/);

  // 5) 실제 시뮬레이션에서 invariantsVerified: false 또는 원장 변조 시 INVARIANT_VIOLATION Hard Gate 도달
  const cleanSim = simulateStrategy(synth, genome, { initialCapital: 10_000_000 });
  assert.equal(cleanSim.invariantsVerified, true);
  const brokenInvEval = evaluateSimulation({
    ...cleanSim,
    invariantsVerified: false,
    invariantViolationReason: '강제 주입 현금 보존식 위반',
  });
  assert.equal(brokenInvEval.hardGatesPassed, false);
  assert.ok(brokenInvEval.gateFailures.includes('INVARIANT_VIOLATION'));
  assert.equal(brokenInvEval.totalScore, 0);
  assert.equal(brokenInvEval.metricVector.dsrQuality, 0);
});

test('[회귀 #4 Opus M1] evaluateSimulation 마찰 우회(FRICTION_RELAXED) 전면 차단 및 2배 스트레스 보수 설정 허용', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'm1-friction-relaxed',
    tradingDays: 260,
    startDate: '20220103',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });

  // 1) parityMode: true -> FRICTION_RELAXED + 6키 모두 0
  const paritySim = simulateStrategy(synth, genome, {
    initialCapital: 10_000_000,
    parityMode: true,
    parityFeeBps: 1.5,
    paritySlippageBps: 5,
  });
  const parityEval = evaluateSimulation(paritySim);
  assert.equal(parityEval.hardGatesPassed, false);
  assert.ok(parityEval.gateFailures.includes('FRICTION_RELAXED'));
  assert.equal(parityEval.totalScore, 0);
  assert.equal(parityEval.deterministicScore, 0);
  assert.deepEqual(Object.values(parityEval.metricVector), [0, 0, 0, 0, 0, 0]);

  // 2) 개별 B군 물리 완화 설정 모두 FRICTION_RELAXED 거부
  const relaxedPartials = [
    { applySellTax: false },
    { applyPriceLimits: false },
    { applyTickRounding: false },
    { costMultiplier: 0.5 },
    { commissionBps: 0.5 },
    { halfSpreadBps: 1 },
    { impactCoeff: 0 },
    { maxAdvParticipation: 0.5 },
  ];
  for (const partial of relaxedPartials) {
    const relaxedSim = simulateStrategy(synth, genome, {
      initialCapital: 10_000_000,
      friction: partial,
    });
    const ev = evaluateSimulation(relaxedSim);
    assert.equal(ev.hardGatesPassed, false, `완화 설정(${JSON.stringify(partial)}) 차단`);
    assert.ok(ev.gateFailures.includes('FRICTION_RELAXED'), `FRICTION_RELAXED 포함: ${JSON.stringify(partial)}`);
    assert.equal(ev.totalScore, 0);
  }

  // 3) frictionVersion 위조 -> FRICTION_RELAXED
  const stdSim = simulateStrategy(synth, genome, { initialCapital: 10_000_000 });
  const tamperedVerEval = evaluateSimulation({ ...stdSim, frictionVersion: 'krx-b-physics-v1:tampered' });
  assert.equal(tamperedVerEval.hardGatesPassed, false);
  assert.ok(tamperedVerEval.gateFailures.includes('FRICTION_RELAXED'));

  // 4) costMultiplier = 2 (보수적 2배 스트레스 설정) -> FRICTION_RELAXED 미발생 허용
  const stress2xSim = simulateStrategy(synth, genome, {
    initialCapital: 10_000_000,
    friction: { costMultiplier: 2 },
  });
  const stress2xEval = evaluateSimulation(stress2xSim);
  assert.equal(stress2xEval.gateFailures.includes('FRICTION_RELAXED'), false);
});

test('[회귀 #5 Astra M1] 거래별 비용 NaN · 음수 · 합계 불일치 · evalTotalCost 불일치 즉시 게이트 실패(6키 모두 0)', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'm1-cost-integrity',
    tradingDays: 260,
    startDate: '20220103',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const sim = simulateStrategy(synth, genome, { initialCapital: 10_000_000 });
  assert.ok(sim.trades.length >= 2);

  const checkRejected = (mutated: SimulationResult, label: string) => {
    const ev = evaluateSimulation(mutated);
    assert.equal(ev.hardGatesPassed, false, `${label}: hardGatesPassed === false`);
    assert.equal(ev.totalScore, 0, `${label}: totalScore === 0`);
    assert.equal(ev.deterministicScore, 0, `${label}: deterministicScore === 0`);
    assert.deepEqual(Object.values(ev.metricVector), [0, 0, 0, 0, 0, 0], `${label}: 6키 모두 0`);
    assert.ok(
      ev.gateFailures.includes('MISSING_COST_BREAKDOWN') || ev.gateFailures.includes('NON_FINITE_METRIC'),
      `${label}: MISSING_COST_BREAKDOWN 또는 NON_FINITE_METRIC 포함`,
    );
  };

  // NaN commission
  const nanComm = structuredClone(sim);
  nanComm.trades[0].cost.commission = Number.NaN;
  checkRejected(nanComm, 'NaN commission');

  // 음수 tax
  const negTax = structuredClone(sim);
  negTax.trades[0].cost.tax = -10;
  checkRejected(negTax, '음수 tax');

  // commission + tax + slippage !== totalCost (> 1e-6)
  const badSum = structuredClone(sim);
  badSum.trades[0].cost.totalCost += 0.01;
  checkRejected(badSum, '거래별 합계 불일치');

  // evalTotalCost 불일치 (> 1e-6)
  const badEvalTotal = structuredClone(sim);
  badEvalTotal.evalTotalCost += 0.01;
  checkRejected(badEvalTotal, 'evalTotalCost 불일치');
});

test('[회귀 #6 + #16 Astra M2 + Opus m9/m12] Bailey & López de Prado(2014) DSR 수치 골든값 + 비정상 numTrials/분산 Fail-Closed + trialsVarianceSource', () => {
  // 1) Bailey & López de Prado(2014) 공식 수치 골든값 직접 검증
  const gamma = 0.5772156649015329;
  const nTrials = 100;
  const vDaily = 0.0025; // sqrt(V) = 0.05
  const expectedSrStar =
    Math.sqrt(vDaily) *
    ((1 - gamma) * normalInvCdf(1 - 1 / nTrials) + gamma * normalInvCdf(1 - 1 / (nTrials * Math.E)));
  const actualSrStar = computeExpectedMaxSharpe(nTrials, vDaily);
  assert.ok(Math.abs(actualSrStar - expectedSrStar) < 1e-10, `SR* 골든값 일치(${actualSrStar} vs ${expectedSrStar})`);
  assert.ok(actualSrStar > 0.126 && actualSrStar < 0.127, 'N=100, V=0.0025의 SR* ≈ 0.12653');

  // 관측 SR=0.15, T=252, γ3=-0.5, γ4=4.0에서 닫힌 형식 골든 DSR 검증
  const srObs = 0.15;
  const T = 252;
  const skew = -0.5;
  const kurt = 4.0;
  const seGolden = Math.sqrt((1 - skew * srObs + ((kurt - 1) / 4) * srObs * srObs) / (T - 1));
  const goldenDsr = normalCdf((srObs - expectedSrStar) / seGolden);
  const actualDsr = computeProbabilisticSharpeRatio(srObs, actualSrStar, T, skew, kurt);
  assert.ok(Math.abs(actualDsr - goldenDsr) < 1e-10, `DSR 골든값 일치(${actualDsr} vs ${goldenDsr})`);

  // 2) trialsVarianceSource 명시('default_conservative' vs 'empirical')
  const sampleReturns = Array.from({ length: 300 }, (_, i) => 0.001 + Math.sin(i * 0.6) * 0.009);
  const dsrDefault = computeDeflatedSharpeRatio({ dailyReturns: sampleReturns, numTrials: 20 });
  assert.equal(dsrDefault.trialsVarianceSource, 'default_conservative');
  const dsrEmpirical = computeDeflatedSharpeRatio({
    dailyReturns: sampleReturns,
    numTrials: 20,
    trialsVarianceDaily: 0.003,
  });
  assert.equal(dsrEmpirical.trialsVarianceSource, 'empirical');
  assert.equal(dsrEmpirical.trialsVarianceUsed, 0.003);

  // 3) 비정상 numTrials / trialsVarianceDaily -> 조용히 0 폴백 금지, 즉시 예외
  assert.throws(() => computeExpectedMaxSharpe(0, 0.0025), /numTrials/);
  assert.throws(() => computeExpectedMaxSharpe(-3, 0.0025), /numTrials/);
  assert.throws(() => computeExpectedMaxSharpe(2.5, 0.0025), /numTrials/);
  assert.throws(() => computeExpectedMaxSharpe(Number.NaN, 0.0025), /numTrials/);
  assert.throws(() => computeExpectedMaxSharpe(10, Number.NaN), /trialsVarianceDaily/);
  assert.throws(() => computeExpectedMaxSharpe(10, -0.001), /trialsVarianceDaily/);
  assert.throws(() => computeExpectedMaxSharpe(10, Number.POSITIVE_INFINITY), /trialsVarianceDaily/);
  assert.throws(() => computeExpectedMaxSharpe(10, 0), /trialsVarianceDaily/);
  assert.throws(
    () => computeDeflatedSharpeRatio({ dailyReturns: sampleReturns, numTrials: 0 }),
    /numTrials/,
  );
  assert.throws(
    () =>
      computeDeflatedSharpeRatio({
        dailyReturns: sampleReturns,
        numTrials: 10,
        trialsVarianceDaily: -0.01,
      }),
    /trialsVarianceDaily/,
  );

  // 4) evaluateSimulation에 비정상 nBudget/trialsVarianceDaily 전달 시 NON_FINITE_METRIC 게이트 실패
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'm2-dsr-gate',
    tradingDays: 220,
    startDate: '20220103',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const sim = simulateStrategy(synth, genome, { initialCapital: 10_000_000 });
  const badVarEval = evaluateSimulation(sim, {
    nBudget: 5,
    nCumulative: 10,
    trialsVarianceDaily: Number.NaN,
  });
  assert.equal(badVarEval.hardGatesPassed, false);
  assert.ok(badVarEval.gateFailures.includes('NON_FINITE_METRIC'));
  assert.equal(badVarEval.totalScore, 0);

  const badTrialEval = evaluateSimulation(sim, { nBudget: 0, nCumulative: 0 });
  assert.equal(badTrialEval.hardGatesPassed, false);
  assert.ok(badTrialEval.gateFailures.includes('NON_FINITE_METRIC'));
  assert.equal(badTrialEval.totalScore, 0);
});

test('[회귀 #7 Astra M3 + Opus m6] 최종 체결가 ±30% 상하한가 밴드 차단 및 B군 ADV20 20% 참여율 상한 강제', () => {
  // 1) 전일 종가 10,000원 -> 당일 시가 12,940원(+29.4%, 사전 29.5% 근접 판정 통과)이나
  //    슬리피지+호가 반올림 후 최종 체결가가 13,000원(+30%)을 초과하면 반드시 차단
  assert.equal(isPriceLimitBlocked(10_000, 12_940, 'buy'), false, '사전 29.5% 판정은 통과하는 경계값');
  const postSlipLimitBars: Bar[] = [];
  for (let i = 0; i < 35; i++) {
    const basePx = i < 15 ? 10_000 : i < 20 ? 9_400 : i === 20 ? 10_000 : 10_200;
    const open = i === 21 ? 12_940 : basePx;
    const close = i === 21 ? 12_940 : basePx;
    postSlipLimitBars.push({
      date: `2024${String(Math.floor(i / 28) + 1).padStart(2, '0')}${String((i % 28) + 1).padStart(2, '0')}`,
      open,
      high: Math.max(open, close) + 50,
      low: Math.min(open, close) - 50,
      close,
      volume: 50_000,
    });
  }
  const fastCross = fromLegacyStrategy({
    code: '900001',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 5 },
  });
  // 슬리피지+반올림 후 fillPrice가 13,000원 초과(예: ~13,040원)가 되어 최종 체결가 ±30% 밴드 검사에서 차단
  const previewFill = computeFillPriceAndCost({
    side: 'buy',
    referencePrice: 12_940,
    qty: 300,
    isEtf: false,
    dailyVol: 0.03,
    advNotional: 500_000_000,
    config: { costMultiplier: 10 },
  });
  assert.ok(previewFill.fillPrice > 13_000, `슬리피지 후 최종 체결가(${previewFill.fillPrice}) > 13,000원`);
  const limitSim = simulateStrategy(wrapSingleUniverse('900001', postSlipLimitBars, false), fastCross, {
    initialCapital: 5_000_000,
    friction: { costMultiplier: 10 },
  });
  assert.ok(limitSim.blockedByPriceLimit >= 1, '슬리피지 반영 최종 체결가 ±30% 초과가 차단되어야 합니다.');
  assert.equal(
    limitSim.trades.some((tr) => tr.bar === 21 && tr.side === 'buy'),
    false,
    '상한가 13,000원 초과 매수는 절대 체결되어서는 안 됩니다.',
  );

  // 2) 저유동성 종목에서 ADV20의 20% 물리 참여율 상한 강제
  const lowAdvBars: Bar[] = [];
  for (let i = 0; i < 60; i++) {
    const px = i < 25 ? 10_000 : i < 30 ? 9_500 : 10_500 + (i - 30) * 50;
    lowAdvBars.push({
      date: `2024${String(Math.floor(i / 28) + 1).padStart(2, '0')}${String((i % 28) + 1).padStart(2, '0')}`,
      open: px,
      high: px + 100,
      low: px - 100,
      close: px,
      volume: 20, // 일 거래대금 ~200,000원 -> 20% 상한 = ~40,000원(최대 3~4주)
    });
  }
  const advSim = simulateStrategy(wrapSingleUniverse('900001', lowAdvBars, false), fastCross, {
    initialCapital: 20_000_000,
  });
  assert.ok(advSim.cappedByAdvParticipation >= 1 || advSim.trades.length > 0);
  const adv20 = rollingAdvSeries(lowAdvBars, 20);
  for (const tr of advSim.trades) {
    const barAdv = adv20[tr.bar - 1];
    assert.ok(
      tr.notional <= barAdv * 0.2 + 1e-6,
      `ADV20 20% 참여율 상한 준수(notional=${tr.notional}, cap=${barAdv * 0.2})`,
    );
  }
});

test('[회귀 #8 Astra M4 + Opus m8] 매수 수수료 실현손익 안분 반영 및 부분 청산 포지션 에피소드 누적 손익/연패 추적', () => {
  // 1) 단일 왕복 매수->매도 시 realizedPnl이 매수 수수료+매도 수수료+매도세 전부 차감한 순현금 변화와 정확히 일치
  const bars: Bar[] = [];
  for (let i = 0; i < 40; i++) {
    // bar 10 상향 돌파 매수(bar 11), bar 20 하향 돌파 매도(bar 21)
    let px = 10_000;
    if (i < 8) px = 10_200;
    else if (i < 10) px = 9_600;
    else if (i < 18) px = 10_800;
    else px = 9_500;
    bars.push({
      date: `2024${String(Math.floor(i / 28) + 1).padStart(2, '0')}${String((i % 28) + 1).padStart(2, '0')}`,
      open: px,
      high: px + 50,
      low: px - 50,
      close: px,
      volume: 500_000,
    });
  }
  const g = fromLegacyStrategy({
    code: '900001',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 5 },
  });
  const sim = simulateStrategy(wrapSingleUniverse('900001', bars, false), g, {
    initialCapital: 5_000_000,
  });
  const buyTr = sim.trades.find((t) => t.side === 'buy');
  const sellTr = sim.trades.find((t) => t.side === 'sell');
  assert.ok(buyTr && sellTr, '최소 1회 왕복 체결이 있어야 합니다.');
  const exactCashPnl =
    (sellTr!.notional - sellTr!.cost.commission - sellTr!.cost.tax) -
    (buyTr!.notional + buyTr!.cost.commission);
  assert.ok(
    Math.abs((sellTr!.realizedPnl ?? 0) - exactCashPnl) < 1e-6,
    `매수 수수료 포함 실현손익 일치(realizedPnl=${sellTr!.realizedPnl}, exactCashPnl=${exactCashPnl})`,
  );
  assert.ok(
    Math.abs(sim.episodePnls[0] - exactCashPnl) < 1e-6,
    'episodePnls[0]이 전체 왕복 순손익과 일치해야 합니다.',
  );

  // 2) 다중 부분 청산 에피소드: 1차 부분 매도 큰 손실 + 최종 매도 소폭 이익 -> 전체 에피소드 순손실로 집계 및 연패 쿨다운 발동
  //    bar 11에 ~480주 매수(@ ~10,400원), 이후 20봉간 저거래량(vol=1,000 -> ADV20 ≈ 10.5M, 20% ≈ 2.1M) 유지 후
  //    time_stop(maxBars=20) 발동:
  //    - bar 31: 시가 8,500원 급락 상태에서 ADV 20% 상한으로 절반가량 1차 부분 청산(큰 손실)
  //    - bar 32: 시가 10,800원 반등 상태에서 time_stop 재발동으로 잔여 수량 완전 청산(소폭 이익)
  //    최종 단건은 양수이나 전체 에피소드는 순손실이므로 episodePnls[0] < 0 및 loss_streak_cooldown 발동!
  const splitExitBars: Bar[] = [];
  for (let i = 0; i < 45; i++) {
    const d = `2024${String(Math.floor(i / 28) + 1).padStart(2, '0')}${String((i % 28) + 1).padStart(2, '0')}`;
    let px = 10_000;
    let vol = 5_000;
    if (i < 8) {
      px = 10_200;
    } else if (i < 10) {
      px = 9_500;
    } else if (i === 10) {
      px = 10_400;
    } else if (i <= 31) {
      px = 10_500; // bar 11에 SMA2 > SMA5 상향 돌파 -> bar 12 매수(entryBar = 12)
      vol = 1_000; // ADV20 ≈ 10,500,000 -> 20% ≈ 2,100,000 (~240주 상한)
    } else if (i === 32) {
      px = 8_500; // bar 32 (barsHeld = 20): time_stop 1차 부분 청산(큰 손실)
      vol = 10_000;
    } else if (i === 33) {
      px = 10_800; // bar 33 (barsHeld = 21): time_stop 2차 최종 완전 청산(소폭 이익)
      vol = 10_000;
    } else {
      px = 10_800;
      vol = 10_000;
    }
    splitExitBars.push({ date: d, open: px, high: px + 50, low: px - 50, close: px, volume: vol });
  }
  const splitExitGenome = patchGenome(
    fromLegacyStrategy({
      code: '900001',
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 5 },
    }),
    {
      risk: {
        unconstrained: false,
        rules: [
          {
            kind: 'time_stop',
            params: { maxBars: 20 },
            provenance: { origin: 'manual_preset' },
          },
          {
            kind: 'loss_streak_cooldown',
            params: { maxConsecutiveLosses: 1, cooldownBars: 5 },
            provenance: { origin: 'manual_preset' },
          },
        ],
      },
    },
  );
  const splitExitSim = simulateStrategy(
    wrapSingleUniverse('900001', splitExitBars, false),
    splitExitGenome,
    { initialCapital: 5_000_000 },
  );
  assert.equal(splitExitSim.invariantsVerified, true);
  const sells = splitExitSim.trades.filter((tr) => tr.side === 'sell');
  assert.ok(sells.length >= 2, `부분 청산 2회 이상 발생 확인(실제 ${sells.length}회)`);
  assert.ok(sells[0].positionAfter > 0, '1차 매도는 부분 청산이어야 합니다.');
  assert.ok((sells[0].realizedPnl ?? 0) < 0, '1차 부분 매도는 큰 손실이어야 합니다.');
  const finalCloseSell = sells.find((s) => s.positionAfter === 0);
  assert.ok(finalCloseSell !== undefined, '최종 완전 청산이 존재해야 합니다.');
  assert.ok((finalCloseSell!.realizedPnl ?? 0) > 0, '최종 잔여 매도 단건은 소폭 이익이어야 합니다.');
  // 에피소드 전체 누적 손익은 음수여야 하며, 최종 단건이 양수여도 loss_streak_cooldown이 발동해야 함!
  assert.ok(splitExitSim.episodePnls[0] < 0, `전체 에피소드 누적 손익 음수(${splitExitSim.episodePnls[0]})`);
  const sumTranchePnls = sells.reduce((s, tr) => s + (tr.realizedPnl ?? 0), 0);
  assert.ok(Math.abs(sumTranchePnls - splitExitSim.episodePnls[0]) < 1e-6);
  assert.ok(
    splitExitSim.guardrailTriggers.some((ev) => ev.kind === 'loss_streak_cooldown'),
    '부분 청산 마지막 단건이 이익이어도 전체 에피소드가 손실이면 loss_streak_cooldown이 발동해야 합니다.',
  );
});

test('[회귀 #9 Astra M5] 포트폴리오 전략에도 5종 사이징(fixed_fraction 등)과 max_weight/vol_target/liquidity_cap 가드레일이 실제 적용된다', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'm5-portfolio-sizing',
    tradingDays: 260,
    startDate: '20220103',
  });
  const pRule = {
    kind: 'dual_momentum' as const,
    assets: [synth.assets[0].code, synth.assets[1].code, synth.assets[7].code],
    safeAsset: synth.assets[9].code,
    rebalanceDays: 20,
    lookbackDays: 40,
  };
  const allInGenome = fromLegacyStrategy({ code: pRule.assets[0], rule: pRule });
  const fixed10Genome = patchGenome(allInGenome, {
    sizing: { kind: 'fixed_fraction', fraction: 0.1 },
  });
  const guardedPortGenome = patchGenome(allInGenome, {
    risk: {
      unconstrained: false,
      rules: [
        { kind: 'max_weight', params: { maxWeightPct: 30 }, provenance: { origin: 'manual_preset' } },
        { kind: 'vol_target', params: { volLookback: 20, targetAnnualVolPct: 10, maxScale: 1 }, provenance: { origin: 'manual_preset' } },
        { kind: 'liquidity_cap', params: { advLookback: 20, maxParticipationPct: 0.1 }, provenance: { origin: 'manual_preset' } },
      ],
    },
  });

  const simAllIn = simulateStrategy(synth, allInGenome, { initialCapital: 10_000_000 });
  const simFixed10 = simulateStrategy(synth, fixed10Genome, { initialCapital: 10_000_000 });
  const simGuarded = simulateStrategy(synth, guardedPortGenome, { initialCapital: 10_000_000 });

  assert.equal(simAllIn.invariantsVerified, true);
  assert.equal(simFixed10.invariantsVerified, true);
  assert.equal(simGuarded.invariantsVerified, true);
  assert.ok(simAllIn.trades.length > 0 && simFixed10.trades.length > 0);
  // fixed_fraction=0.1은 all_in 대비 첫 매수 규모와 최종 자본이 명확히 달라야 함
  const maxBuyAllIn = Math.max(...simAllIn.trades.filter((t) => t.side === 'buy').map((t) => t.notional));
  const maxBuyFixed10 = Math.max(...simFixed10.trades.filter((t) => t.side === 'buy').map((t) => t.notional));
  assert.ok(maxBuyFixed10 < maxBuyAllIn * 0.25, `fixed_fraction=0.1(${maxBuyFixed10}) < all_in(${maxBuyAllIn})`);
  assert.notEqual(simAllIn.finalEquity, simFixed10.finalEquity);
  assert.ok(
    simGuarded.guardrailTriggers.some((ev) => ev.kind === 'max_weight'),
    '포트폴리오 전략에서 max_weight 가드레일이 실제로 동작해야 합니다.',
  );
  assert.ok(
    simGuarded.guardrailTriggers.some((ev) => ev.kind === 'vol_target'),
    '포트폴리오 전략에서 vol_target 가드레일이 실제로 동작해야 합니다.',
  );
});

test('[회귀 #10 Astra M6/M7 + Opus m7] 게놈 id 일치 강제 · simulateStrategy 검증 · 무손실 toLegacyProjection · execution.timing/safeAsset/maxAssets · 전체 OHLCV datasetSha', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'm6-m7-contracts',
    tradingDays: 200,
    startDate: '20230102',
  });
  const base = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });

  // 1) 외부 id: 'wrong' 거부 및 simulateStrategy 무효 게놈 차단
  const wrongIdGenome: StrategyGenomeV1 = { ...base, id: 'wrong' };
  assert.equal(validateStrategyGenome(wrongIdGenome).ok, false);
  assert.throws(() => simulateStrategy(synth, wrongIdGenome, { initialCapital: 10_000_000 }), /유효하지 않은 전략 게놈/);

  // 2) 손실 있는 레거시 투영 모두 research_only 반환
  const partialAlloc = patchGenome(base, { sizing: { kind: 'all_in', maxAllocationPct: 50 } });
  const projPartial = toLegacyProjection(partialAlloc);
  assert.equal(projPartial.compatible, false);
  if (!projPartial.compatible) assert.equal(projPartial.reason, 'research_only');

  const closeTimingGenome = patchGenome(base, { execution: { timing: 'next_close' } });
  const projClose = toLegacyProjection(closeTimingGenome);
  assert.equal(projClose.compatible, false);
  if (!projClose.compatible) assert.equal(projClose.reason, 'research_only');

  const badVbTiming = patchGenome(
    fromLegacyStrategy({ code: synth.assets[0].code, rule: STRATEGY_CATALOG.volatility_breakout.presets.basic }),
    { execution: { timing: 'next_open' } },
  );
  assert.equal(toLegacyProjection(badVbTiming).compatible, false);

  const singleWithSafe = patchGenome(base, {
    universe: { codes: [synth.assets[0].code], safeAsset: synth.assets[9].code },
  });
  assert.equal(toLegacyProjection(singleWithSafe).compatible, false);

  // 3) execution.timing === 'next_close'가 실제로 종가 체결을 실행하여 next_open과 다른 결과 산출
  const openSim = simulateStrategy(synth, base, { initialCapital: 10_000_000 });
  const closeSim = simulateStrategy(synth, closeTimingGenome, { initialCapital: 10_000_000 });
  assert.ok(openSim.trades.length > 0 && closeSim.trades.length > 0);
  assert.notEqual(openSim.trades[0].referencePrice, closeSim.trades[0].referencePrice);
  assert.equal(
    closeSim.trades[0].referencePrice,
    synth.assets[0].bars[closeSim.trades[0].bar].close,
    'next_close는 체결일 종가를 기준가로 사용해야 합니다.',
  );

  // 4) universe.safeAsset 및 universe.maxAssets 계약 실제 적용
  const safeSim = simulateStrategy(synth, singleWithSafe, { initialCapital: 10_000_000 });
  assert.equal(safeSim.invariantsVerified, true);
  assert.ok(
    safeSim.trades.some((t) => t.code === synth.assets[9].code),
    '단일 전략의 universe.safeAsset 대피 자산 체결이 실제로 발생해야 합니다.',
  );

  const multiSingleMax1 = patchGenome(base, {
    universe: {
      codes: [synth.assets[0].code, synth.assets[1].code, synth.assets[2].code],
      maxAssets: 1,
    },
  });
  const max1Sim = simulateStrategy(synth, multiSingleMax1, { initialCapital: 10_000_000 });
  assert.equal(max1Sim.invariantsVerified, true);
  // 동시 보유 위험 종목 수가 절대 1개를 초과하지 않음을 검증
  const openMap = new Map<string, number>();
  for (const tr of max1Sim.trades) {
    openMap.set(tr.code, tr.positionAfter);
    const heldCount = Array.from(openMap.values()).filter((q) => q > 0).length;
    assert.ok(heldCount <= 1, `universe.maxAssets=1 위반(동시 보유 ${heldCount}종목)`);
  }

  // 5) fallback datasetSha가 중간 봉 OHLCV 변조에 민감함 검증
  const noShaA: UniverseSeries = { ...synth, datasetSha: undefined };
  const noShaB: UniverseSeries = {
    ...synth,
    datasetSha: undefined,
    assets: synth.assets.map((a, idx) =>
      idx === 0
        ? {
            ...a,
            bars: a.bars.map((b, bi) => (bi === 100 ? { ...b, close: b.close + 100 } : b)),
          }
        : a,
    ),
  };
  assert.notEqual(computeUniverseDatasetSha(noShaA), computeUniverseDatasetSha(noShaB));
});

test('[회귀 #11 Astra M8 + Opus m3/m4] WFO purge/embargo 비축소 · stepBars>=testBars · fitGenome 훅 · CPCV 나머지 보존 & negativeOosPathRatio', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'm8-wfo-cpcv',
    tradingDays: 400,
    startDate: '20220103',
  });

  // 1) stepBars < testBars -> OOS 중복 집계 방지를 위해 즉시 오류
  assert.throws(
    () =>
      buildExpandingPurgedWalkForward(synth.dates, {
        minTrainBars: 120,
        testBars: 60,
        stepBars: 30,
        purgeBars: 5,
        embargoBars: 5,
      }),
    /stepBars/,
  );

  // 2) purgeBars가 요청보다 절대 축소되지 않음(minTrainBars=5, purgeBars=10 -> 첫 폴드 스킵)
  const strictPurge = buildExpandingPurgedWalkForward(synth.dates.slice(0, 100), {
    minTrainBars: 5,
    testBars: 20,
    purgeBars: 10,
    embargoBars: 5,
  });
  for (const f of strictPurge.folds) {
    assert.equal(f.purgeEnd - f.purgeStart, 10, 'purgeBars 축소 금지');
    assert.equal(f.embargoEnd - f.embargoStart, 5, 'embargoBars 축소 금지');
    assert.ok(f.trainEnd > f.trainStart);
  }

  // 3) WFO optional fitGenome(trainSlice, fold) 훅 검증
  const baseGenome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.basic,
  });
  const fitSliceLengths: number[] = [];
  const wf = runWalkForwardEvaluation(
    synth,
    baseGenome,
    { minTrainBars: 150, testBars: 60, purgeBars: 5, embargoBars: 5, holdoutBars: 40 },
    {
      initialCapital: 10_000_000,
      fitGenome: (trainSlice, fold) => {
        fitSliceLengths.push(trainSlice.dates.length);
        assert.equal(trainSlice.dates.length, fold.trainEnd - fold.trainStart);
        assert.equal(trainSlice.dates[trainSlice.dates.length - 1], fold.trainEndDate);
        return baseGenome;
      },
    },
  );
  assert.equal(fitSliceLengths.length, wf.folds.length);
  assert.equal(new Set(wf.combinedOosDates).size, wf.combinedOosDates.length, 'OOS 날짜 중복 0건');

  // 4) CPCV: 나머지 날짜 유실 0(103일 / 6그룹), 양측 purge+embargo 마스크, 용량 부족 거부, negativeOosPathRatio 명칭
  const returns103 = Array.from({ length: 103 }, (_, i) => Math.sin(i * 0.5) * 0.01 + 0.0005);
  const cpcvOk = runCpcvDiagnostic(returns103, { nGroups: 6, kTestGroups: 2, purgeBars: 3, embargoBars: 3 });
  assert.equal(cpcvOk.status, 'ok');
  assert.equal(cpcvOk.totalSamples, 103);
  assert.equal(cpcvOk.groupBounds[0].start, 0);
  assert.equal(cpcvOk.groupBounds[cpcvOk.groupBounds.length - 1].end, 103);
  const sumGroupLen = cpcvOk.groupBounds.reduce((s, b) => s + (b.end - b.start), 0);
  assert.equal(sumGroupLen, 103, 'CPCV 나머지 날짜 유실 0건');
  assert.equal('pboProxy' in cpcvOk, false, 'pboProxy 대신 negativeOosPathRatio 사용');
  assert.ok(cpcvOk.negativeOosPathRatio >= 0 && cpcvOk.negativeOosPathRatio <= 1);
  // 경로 [0, 2]처럼 학습 블록 1이 좌우 테스트 블록 사이에 끼인 경우 purge와 embargo가 모두 적용됨
  const path02 = cpcvOk.pathDetails.find((p) => p.testGroups[0] === 0 && p.testGroups[1] === 2);
  assert.ok(path02 !== undefined);
  assert.equal(path02!.purgedCount, 3);
  assert.equal(path02!.embargoedCount, 6); // 블록 0 우측 3 + 블록 2 우측 3

  // 경계 용량 부족(purgeBars=10, embargoBars=10 -> 최소 그룹 크기 17 < 21) 시 축소 대신 INSUFFICIENT_DATA 거부
  const cpcvTooBigPurge = runCpcvDiagnostic(returns103, {
    nGroups: 6,
    kTestGroups: 2,
    purgeBars: 10,
    embargoBars: 10,
  });
  assert.equal(cpcvTooBigPurge.status, 'INSUFFICIENT_DATA');
  assert.equal(cpcvTooBigPurge.totalPaths, 0);
});

test('[회귀 #12 Astra M9 + Opus M3 + Astra m1] 가드레일 유도 3분할 · 미접촉 Holdout U/H/E · LOO 예산 예약 · 실측 candidateRulesTested', () => {
  const trainA = createTrainBenchmarkUniverse();
  const baseGenome = fromLegacyStrategy({
    code: trainA.assets[4].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });

  // tight maxTrials=10으로 예산 제한 시 candidateRulesTested는 전체 후보 수보다 작은 실제 시뮬레이션 횟수여야 함
  const tight = induceGuardrails(trainA, baseGenome, {
    initialCapital: 10_000_000,
    seed: 'm9-tight-budget',
    bootstrapB: 50,
    maxTrials: 10,
    maxRules: 3,
    minTrainBars: 400,
    testBars: 120,
    purgeBars: 5,
    embargoBars: 5,
  });
  assert.equal(tight.status, 'ok');
  if (tight.status === 'ok') {
    assert.ok(tight.trialsConsumed <= 10, `총 예산 준수(${tight.trialsConsumed} <= 10)`);
    assert.ok(tight.candidateRulesTested <= tight.trialsConsumed, '실측 평가 횟수가 소비 시행 횟수 이하');
    assert.ok(tight.candidateRulesTested < 10, '후보 풀 전체 길이가 아니라 실제 평가 실행 횟수만 기록');
    // 기본 holdoutBars = 20% = 200봉, 최종 U/H/E 평가는 오직 [800, 1000) 미접촉 구간
    assert.equal(tight.splitBoundaries.holdoutEnd - tight.splitBoundaries.holdoutStart, 200);
    assert.equal(tight.ablationReport.arms.U.simulation.evalDates.length, 200);
    assert.deepEqual(
      tight.ablationReport.arms.U.simulation.evalDates,
      trainA.dates.slice(800, 1000),
    );
    // holdoutBars <= 0 요청은 Fail-Closed 거부
    const zeroHoldout = induceGuardrails(trainA, baseGenome, {
      initialCapital: 10_000_000,
      holdoutBars: 0,
    });
    assert.equal(zeroHoldout.status, 'INSUFFICIENT_DATA');
  }
});

test('[회귀 #13 Astra M10 + Opus M2] evalStartIndex 이전 워밍업 거래로 OOS 활동 하한·비용을 채우는 우회 차단', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'm10-eval-window-align',
    tradingDays: 180,
    startDate: '20230102',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const sim = simulateStrategy(synth, genome, {
    initialCapital: 10_000_000,
    evalStartIndex: 140,
  });
  assert.equal(sim.evalStartIndex, 140);
  const evalTrades = sim.trades.filter((t) => t.bar >= 140);
  const expectedEvalCost = evalTrades.reduce((s, t) => s + t.cost.totalCost, 0);
  assert.ok(Math.abs(sim.evalTotalCost - expectedEvalCost) < 1e-6);

  // 모든 거래가 evalStartIndex 이전(bar < 140)에만 있고 평가 구간에는 거래가 0건인 반례 구성
  const warmupOnlyTrades = sim.trades.filter((t) => t.bar < 140);
  assert.ok(warmupOnlyTrades.length >= 2, '워밍업 구간에 거래가 존재해야 합니다.');
  const warmupTotalCost = warmupOnlyTrades.reduce((s, t) => s + t.cost.totalCost, 0);
  const warmupOnlySim: SimulationResult = {
    ...sim,
    trades: warmupOnlyTrades,
    totalCommission: warmupOnlyTrades.reduce((s, t) => s + t.cost.commission, 0),
    totalTax: warmupOnlyTrades.reduce((s, t) => s + t.cost.tax, 0),
    totalSlippage: warmupOnlyTrades.reduce((s, t) => s + t.cost.slippage, 0),
    totalCost: warmupTotalCost,
    evalTotalCommission: 0,
    evalTotalTax: 0,
    evalTotalSlippage: 0,
    evalTotalCost: 0,
  };
  const ev = evaluateSimulation(warmupOnlySim);
  assert.equal(ev.metrics.independentRoundTrips, 0);
  assert.equal(ev.metrics.distinctTradeDays, 0);
  assert.equal(ev.metrics.totalCost, 0);
  assert.equal(ev.hardGatesPassed, false);
  assert.ok(ev.gateFailures.includes('MIN_ROUND_TRIPS'));
  assert.ok(ev.gateFailures.includes('MISSING_COST_BREAKDOWN'));
  assert.equal(ev.totalScore, 0);
});

test('[회귀 #14 Astra M12] Paired Bootstrap 공통 날짜 교집합 1:1 정렬 및 길이 불일치·NaN/Infinity 즉시 거부', () => {
  // 1) 앞뒤 구간이 서로 달라도 date 키 교집합에서 수익률이 동일하면 Paired 차이 정확히 0
  const datesA = ['20240101', '20240102', '20240103', '20240104', '20240105', '20240108'];
  const retA = [0.05, 0.01, -0.02, 0.015, -0.005, 0.02];
  const datesB = ['20240102', '20240103', '20240104', '20240105', '20240108', '20240109'];
  const retB = [0.01, -0.02, 0.015, -0.005, 0.02, -0.09];

  const aligned = alignDatedReturnSeries(datesA, retA, datesB, retB);
  assert.deepEqual(aligned.commonDates, ['20240102', '20240103', '20240104', '20240105', '20240108']);
  assert.deepEqual(aligned.alignedA, aligned.alignedB);

  const diff = comparePairedReturnSeries(retA, retB, {
    datesA,
    datesB,
    seed: 'date-intersection-zero',
    bootstrapB: 60,
  });
  assert.equal(diff.netReturn.mean, 0);
  assert.equal(diff.mdd.mean, 0);
  assert.equal(diff.cvar95.mean, 0);

  // 2) 날짜 키 없이 길이가 다르면 조용히 자르지 않고 즉시 오류
  assert.throws(
    () => comparePairedReturnSeries([0.01, 0.02, 0.03], [0.01, 0.02], { bootstrapB: 40 }),
    /일치하지 않습니다/,
  );

  // 3) NaN / Infinity 표본 즉시 거부
  assert.throws(
    () => comparePairedReturnSeries([0.01, Number.NaN, 0.02], [0.01, 0.0, 0.02], { bootstrapB: 40 }),
    /비유한/,
  );
  assert.throws(
    () =>
      alignDatedReturnSeries(
        ['20240101', '20240102'],
        [0.01, Number.POSITIVE_INFINITY],
        ['20240101', '20240102'],
        [0.01, 0.02],
      ),
    /비유한/,
  );

  // 4) 다종목 부트스트랩: 길이 불일치 및 NaN 즉시 거부
  const rng = createSeededRng('multi-asset-neg');
  assert.throws(
    () => pairedMultiAssetBootstrapSample({ A: [0.01, 0.02, 0.03], B: [0.01, 0.02] }, 2, rng),
    /불일치/,
  );
  assert.throws(
    () => pairedMultiAssetBootstrapSample({ A: [0.01, Number.NaN], B: [0.01, 0.02] }, 2, rng),
    /비유한/,
  );
});

// ============================================================================
// 2차 양대 재감사 최종 핀셋 보완 12개 항목 전 반례 회귀 테스트
// ============================================================================

test('[2차 회귀 #1 Astra B1] 장중 변동성 돌파 시 안전자산 시가 소급 매도 Look-ahead 차단(당일 고가 변경 시 안전자산 당일 시가 매도 불변)', () => {
  const makeUniverseWithBar16High = (bar16High: number, safeBar16Open = 10_000): UniverseSeries => {
    const dates: string[] = [];
    const riskyBars: Bar[] = [];
    const safeBars: Bar[] = [];

    for (let i = 0; i < 25; i++) {
      const date = `202401${String(i + 1).padStart(2, '0')}`;
      dates.push(date);
      // 0..14: 완만 하락(prev.close <= sma5 -> 안전자산 대피 유지)
      // 15: 종가 11,000으로 sma5 상향 돌파 -> 16일 시가 기준 돌파 대기(armed)
      // 16: open 11,000, prevRange = 1,000, k=0.5 -> 목표가 11,500
      let open = 10_500 - i * 40;
      let close = open - 20;
      let high = open + 200;
      let low = close - 200;
      if (i === 15) {
        open = 10_500;
        high = 11_200;
        low = 10_200; // range = 1,000
        close = 11_000; // > sma5(~9,940)
      } else if (i === 16) {
        open = 11_000;
        high = bar16High;
        low = 10_900;
        close = 11_100;
      } else if (i > 16) {
        open = 11_100;
        high = 11_200;
        low = 11_000;
        close = 11_100;
      }
      riskyBars.push({ date, open, high, low, close, volume: 1_000_000 });

      const sOpen = i === 16 ? safeBar16Open : 10_000;
      safeBars.push({
        date,
        open: sOpen,
        high: Math.max(sOpen, 10_000) + 50,
        low: Math.min(sOpen, 10_000) - 50,
        close: sOpen,
        volume: 1_000_000,
      });
    }

    return {
      datasetKind: 'synthetic_regime_benchmark',
      dates,
      assets: [
        { code: '900001', isEtf: false, bars: riskyBars },
        { code: '900010', isEtf: true, bars: safeBars },
      ],
      benchmarkCode: '900010',
    };
  };

  const vbWithSafe = patchGenome(
    fromLegacyStrategy({
      code: '900001',
      rule: {
        kind: 'volatility_breakout',
        k: 0.5,
        useAdaptiveNoise: false,
        noiseLookback: 5,
        trendMaPeriod: 5,
        holdDays: 1,
      },
    }),
    {
      universe: { codes: ['900001'], safeAsset: '900010' },
      execution: { timing: 'intraday_breakout' },
    },
  );
  assert.equal(validateStrategyGenome(vbWithSafe).ok, true);

  // 위험자산 bar 16 고가만 돌파(11,800 >= 11,500) vs 미돌파(11,100 < 11,500)로 변경
  const breakoutSim = simulateStrategy(makeUniverseWithBar16High(11_800), vbWithSafe, {
    initialCapital: 10_000_000,
  });
  const noBreakoutSim = simulateStrategy(makeUniverseWithBar16High(11_100), vbWithSafe, {
    initialCapital: 10_000_000,
  });

  assert.equal(breakoutSim.invariantsVerified, true);
  assert.equal(noBreakoutSim.invariantsVerified, true);
  // bar 16 진입 전 안전자산을 보유하고 있었음을 확인
  assert.ok(
    breakoutSim.trades.some((t) => t.bar < 16 && t.code === '900010' && t.side === 'buy'),
    'bar 16 이전에 안전자산 대피 매수가 존재해야 합니다.',
  );
  // 위험자산은 돌파 시나리오에서만 bar 16 장중 진입
  assert.equal(
    breakoutSim.trades.some((t) => t.bar === 16 && t.code === '900001' && t.side === 'buy'),
    true,
  );
  assert.equal(
    noBreakoutSim.trades.some((t) => t.bar === 16 && t.code === '900001' && t.side === 'buy'),
    false,
  );
  // 핵심 반례 단언: 위험자산 당일 고가만 변경했을 때 안전자산의 당일 시가 매도 체결은 완전히 동일해야 함
  const safeSellsBreakout = breakoutSim.trades.filter(
    (t) => t.bar === 16 && t.code === '900010' && t.side === 'sell',
  );
  const safeSellsNoBreakout = noBreakoutSim.trades.filter(
    (t) => t.bar === 16 && t.code === '900010' && t.side === 'sell',
  );
  assert.deepEqual(safeSellsBreakout, safeSellsNoBreakout);
  const safeAllBar16Breakout = breakoutSim.trades.filter((t) => t.bar === 16 && t.code === '900010');
  const safeAllBar16NoBreakout = noBreakoutSim.trades.filter((t) => t.bar === 16 && t.code === '900010');
  assert.deepEqual(safeAllBar16Breakout, safeAllBar16NoBreakout);

  // 안전자산이 bar 16 시가에 하한가(-30%)로 매도 불가해 계속 보유 중인 경우에도 장중 돌파 시 소급 매도하지 않음
  const lockedBreakout = simulateStrategy(makeUniverseWithBar16High(11_800, 7_000), vbWithSafe, {
    initialCapital: 10_000_000,
  });
  const lockedNoBreakout = simulateStrategy(makeUniverseWithBar16High(11_100, 7_000), vbWithSafe, {
    initialCapital: 10_000_000,
  });
  assert.equal(
    lockedBreakout.trades.filter((t) => t.bar === 16 && t.code === '900010' && t.side === 'sell').length,
    0,
  );
  assert.deepEqual(
    lockedBreakout.trades.filter((t) => t.bar === 16 && t.code === '900010'),
    lockedNoBreakout.trades.filter((t) => t.bar === 16 && t.code === '900010'),
  );
});

test('[2차 회귀 #2 Astra B2 + Opus M1] evaluateSimulation · evaluatePromotionGuard 활동 하한 하향 우회 차단(INVALID_THRESHOLD) 및 비율/카운트 범위 검증', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r2-b2-thresholds',
    tradingDays: 260,
    startDate: '20220103',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const fullSim = simulateStrategy(synth, genome, { initialCapital: 10_000_000 });
  const baselineEval = evaluateSimulation(fullSim);
  assert.equal(baselineEval.hardGatesPassed, true);

  // 1) evaluateSimulation: NaN / Infinity / 음수 활동 하한 -> INVALID_THRESHOLD + totalScore === 0
  for (const badOpt of [
    { minSampleDays: Number.NaN },
    { minSampleDays: -1 },
    { minRoundTrips: Number.NaN },
    { minRoundTrips: -2 },
    { minTradeDays: Number.POSITIVE_INFINITY },
    { minTradeDays: -1 },
    { minExposure: Number.NaN },
    { minExposure: -0.01 },
    { minExposure: 1.5 },
  ]) {
    const res = evaluateSimulation(fullSim, badOpt);
    assert.equal(res.hardGatesPassed, false, `무효 하한 거부: ${JSON.stringify(badOpt)}`);
    assert.ok(res.gateFailures.includes('INVALID_THRESHOLD'), `INVALID_THRESHOLD 포함: ${JSON.stringify(badOpt)}`);
    assert.equal(res.totalScore, 0);
  }

  // 2) evaluateSimulation: 0 또는 기본 하한 미만 값으로 하향 우회 시도 차단(Math.max 고정)
  const weakSim: SimulationResult = {
    ...fullSim,
    dailyReturns: fullSim.dailyReturns.slice(0, 10),
    evalDates: fullSim.evalDates.slice(0, 10),
    exposureSeries: Array.from({ length: 10 }, () => 0.01),
  };
  const bypassAttempt = evaluateSimulation(weakSim, {
    minSampleDays: 1,
    minRoundTrips: 0,
    minTradeDays: 0,
    minExposure: 0,
  });
  assert.equal(bypassAttempt.hardGatesPassed, false);
  assert.ok(bypassAttempt.gateFailures.includes('INSUFFICIENT_SAMPLE'));
  assert.ok(bypassAttempt.gateFailures.includes('MIN_EXPOSURE'));
  assert.equal(bypassAttempt.totalScore, 0);

  // 상향 설정은 정상 적용
  const tightenedEval = evaluateSimulation(fullSim, {
    minRoundTrips: baselineEval.metrics.independentRoundTrips + 100,
  });
  assert.equal(tightenedEval.hardGatesPassed, false);
  assert.ok(tightenedEval.gateFailures.includes('MIN_ROUND_TRIPS'));

  // 3) evaluatePromotionGuard: 하향 우회 차단 + NaN/음수 INVALID_THRESHOLD + 비율/카운트 범위 검증
  const passingPromo = {
    datasetKind: 'observed_daily_adjusted' as const,
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    ...makeConsistentPromotionExecutionFixture(25, 40, 10),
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
  assert.equal(evaluatePromotionGuard(passingPromo).eligible, true);

  // 활동 하한 NaN/비유한/음수 -> INVALID_THRESHOLD
  for (const badThresh of [
    { minRoundTrips: Number.NaN },
    { minRoundTrips: -1 },
    { minTradeDays: Number.POSITIVE_INFINITY },
    { minTradeDays: -3 },
    { minExposure: Number.NaN },
    { minExposure: -0.1 },
    { minExposure: 1.2 },
  ]) {
    const v = evaluatePromotionGuard({ ...passingPromo, ...badThresh });
    assert.equal(v.eligible, false);
    assert.ok(v.reasons.includes('INVALID_THRESHOLD'), `PromotionGuard INVALID_THRESHOLD: ${JSON.stringify(badThresh)}`);
  }

  // 기본 하한 미만 값(0, 1, 0.001)으로 활동성 부족 우회 시도 차단
  const promoBypass = evaluatePromotionGuard({
    ...passingPromo,
    independentRoundTrips: 3,
    distinctTradeDays: 3,
    timeWeightedExposure: 0.01,
    minRoundTrips: 0,
    minTradeDays: 0,
    minExposure: 0,
  });
  assert.equal(promoBypass.eligible, false);
  assert.ok(promoBypass.reasons.includes('MIN_ROUND_TRIPS'));
  assert.ok(promoBypass.reasons.includes('MIN_TRADE_DAYS'));
  assert.ok(promoBypass.reasons.includes('MIN_EXPOSURE'));

  // 비율/확률 [0, 1] 범위 위반 -> INVALID_METRIC_RANGE
  for (const badRatio of [
    { dsrCumulative: 2 },
    { dsrCumulative: -0.1 },
    { dsrCumulative: Number.NaN },
    { dsrBudget: 1.1 },
    { oosPositiveFoldRatio: 1.5 },
    { oosPositiveFoldRatio: -0.1 },
    { oosPositiveFoldRatio: Number.NaN },
    { timeWeightedExposure: 1.2 },
    { timeWeightedExposure: -0.05 },
    { timeWeightedExposure: Number.NaN },
  ]) {
    const v = evaluatePromotionGuard({ ...passingPromo, ...badRatio });
    assert.equal(v.eligible, false);
    assert.ok(v.reasons.includes('INVALID_METRIC_RANGE'), `비율 범위 위반 거부: ${JSON.stringify(badRatio)}`);
  }

  // 활동 카운트 비정수/음수 -> INVALID_METRIC_RANGE
  for (const badCount of [
    { independentRoundTrips: 12.5 },
    { independentRoundTrips: -1 },
    { independentRoundTrips: Number.POSITIVE_INFINITY },
    { distinctTradeDays: 15.5 },
    { distinctTradeDays: Number.NaN },
  ]) {
    const v = evaluatePromotionGuard({ ...passingPromo, ...badCount });
    assert.equal(v.eligible, false);
    assert.ok(v.reasons.includes('INVALID_METRIC_RANGE'), `카운트 위반 거부: ${JSON.stringify(badCount)}`);
  }

  // 시행 횟수 정수 및 순서 정합성(1 <= nBudget <= nCumulative) 위반 -> INVALID_TRIAL_COUNTS
  for (const badTrials of [
    { nBudget: 0, nCumulative: 10 },
    { nBudget: -2, nCumulative: 10 },
    { nBudget: 2.5, nCumulative: 10 },
    { nBudget: Number.NaN, nCumulative: 10 },
    { nBudget: 20, nCumulative: 10 },
    { nBudget: 10, nCumulative: Number.NaN },
  ]) {
    const v = evaluatePromotionGuard({ ...passingPromo, ...badTrials });
    assert.equal(v.eligible, false);
    assert.ok(v.reasons.includes('INVALID_TRIAL_COUNTS'), `시행 횟수 위반 거부: ${JSON.stringify(badTrials)}`);
  }
});

test('[2차 회귀 #3 Astra M1] advLookback < 20(1일 등) 완화 FRICTION_RELAXED 차단 및 B군 시뮬레이션 20일 표준 ADV 상한 강제', () => {
  // 1) isFrictionRelaxed 직접 검증
  for (const badLb of [1, 5, 19, 0, -5, 20.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const cfg = { ...DEFAULT_FRICTION_CONFIG, advLookback: badLb };
    const check = isFrictionRelaxed(cfg, computeFrictionVersion(cfg));
    assert.equal(check.relaxed, true, `advLookback=${String(badLb)}는 완화로 거부되어야 합니다.`);
  }
  const stdCheck = isFrictionRelaxed(DEFAULT_FRICTION_CONFIG, computeFrictionVersion(DEFAULT_FRICTION_CONFIG));
  assert.equal(stdCheck.relaxed, false);

  // 2) 전일 단발 거래량 폭증(1일 ADV 부풀리기) 시에도 B군 시뮬레이션은 20일 ADV 상한을 적용하고 evaluateSimulation은 FRICTION_RELAXED 거부
  const bars: Bar[] = [];
  for (let i = 0; i < 60; i++) {
    const px = i < 25 ? 10_000 : i < 30 ? 9_500 : 10_500 + (i - 30) * 30;
    // bar 30(신호 발생일)에만 거래량 10,000주 폭증, 나머지 20일은 20주 초저유동성
    const volume = i === 30 ? 10_000 : 20;
    bars.push({
      date: `2024${String(Math.floor(i / 28) + 1).padStart(2, '0')}${String((i % 28) + 1).padStart(2, '0')}`,
      open: px,
      high: px + 100,
      low: px - 100,
      close: px,
      volume,
    });
  }
  const fastCross = fromLegacyStrategy({
    code: '900001',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 5 },
  });
  const adv1Sim = simulateStrategy(wrapSingleUniverse('900001', bars, false), fastCross, {
    initialCapital: 20_000_000,
    friction: { advLookback: 1 },
  });
  const adv20 = rollingAdvSeries(bars, 20);
  for (const tr of adv1Sim.trades) {
    const barAdv20 = adv20[tr.bar - 1];
    assert.ok(
      tr.notional <= barAdv20 * 0.2 + 1e-6,
      `advLookback=1 요청에도 B군 20일 ADV 상한 준수(notional=${tr.notional}, adv20Cap=${barAdv20 * 0.2})`,
    );
  }
  const adv1Eval = evaluateSimulation(adv1Sim);
  assert.equal(adv1Eval.hardGatesPassed, false);
  assert.ok(adv1Eval.gateFailures.includes('FRICTION_RELAXED'));
  assert.equal(adv1Eval.totalScore, 0);
});

test('[2차 회귀 #4 Astra M2] 거래별 impactBps / spreadBps 음수·비유한 주입 시 MISSING_COST_BREAKDOWN · FRICTION_RELAXED 및 6키 모두 0', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r2-m2-neg-bps',
    tradingDays: 260,
    startDate: '20220103',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const sim = simulateStrategy(synth, genome, { initialCapital: 10_000_000 });
  assert.ok(sim.trades.length >= 2);

  for (const patch of [
    { impactBps: -1 },
    { spreadBps: -1 },
    { impactBps: Number.NaN },
    { spreadBps: Number.NEGATIVE_INFINITY },
  ]) {
    const tampered = structuredClone(sim);
    Object.assign(tampered.trades[0].cost, patch);
    const ev = evaluateSimulation(tampered);
    assert.equal(ev.hardGatesPassed, false, `음수/비유한 마찰 거부: ${JSON.stringify(patch)}`);
    assert.equal(ev.totalScore, 0);
    assert.equal(ev.deterministicScore, 0);
    assert.deepEqual(Object.values(ev.metricVector), [0, 0, 0, 0, 0, 0]);
    assert.ok(ev.gateFailures.includes('MISSING_COST_BREAKDOWN'));
    assert.ok(ev.gateFailures.includes('FRICTION_RELAXED'));
  }
});

test('[2차 회귀 #5 Astra M3] 평가창 진입 전 보유 포지션 추가매수 후 전량 청산은 신규 독립 왕복으로 오산하지 않는다', () => {
  const stdCfg = { ...DEFAULT_FRICTION_CONFIG };
  const stdVer = computeFrictionVersion(stdCfg);
  const mkTr = (
    bar: number,
    side: 'buy' | 'sell',
    qty: number,
    posAfter: number,
    fillPrice = 10_000,
    realizedPnl?: number,
  ): TradeRecord => ({
    bar,
    date: `202402${String(bar).padStart(2, '0')}`,
    signalDate: `202402${String(bar - 1).padStart(2, '0')}`,
    code: '900001',
    side,
    qty,
    referencePrice: fillPrice,
    fillPrice,
    notional: qty * fillPrice,
    cost: {
      commission: 10,
      tax: 0,
      slippage: 5,
      totalCost: 15,
      impactBps: 1,
      spreadBps: 5,
      frictionVersion: stdVer,
    },
    reason: 'carry-in-test',
    positionAfter: posAfter,
    ...(realizedPnl !== undefined ? { realizedPnl } : {}),
  });

  // evalStartIndex = 20
  // bar 10: 평가창 이전 매수 10주 @ 10,000 (수수료 10)
  // bar 21: 평가창 내 추가매수 2주 @ 10,000 (수수료 10, 누적 원가 120,020) -> 기존 포지션 확장이므로 신규 에피소드 아님!
  // bar 22: 전량 매도 12주 @ 10,050 (수수료 10, 순매도 120,590 -> 실현손익 570) -> 왕복 카운트 0 유지!
  // bar 25: 평가창 내 0 -> 5 신규 진입 @ 10,000 (수수료 10, 원가 50,010)
  // bar 26: 5 -> 0 완전 청산 @ 10,064 (수수료 10, 순매도 50,310 -> 실현손익 300) -> 왕복 카운트 1!
  const carryInOnly: TradeRecord[] = [
    mkTr(10, 'buy', 10, 10),
    mkTr(21, 'buy', 2, 12),
    mkTr(22, 'sell', 12, 0, 10_050, 570),
  ];
  assert.equal(countIndependentRoundTrips(carryInOnly, 20).independentRoundTrips, 0);

  const carryInPlusOneFresh: TradeRecord[] = [
    ...carryInOnly,
    mkTr(25, 'buy', 5, 5),
    mkTr(26, 'sell', 5, 0, 10_064, 300),
  ];
  const counted = countIndependentRoundTrips(carryInPlusOneFresh, 20);
  assert.equal(counted.independentRoundTrips, 1);
  assert.deepEqual(counted.episodePnls, [300]);

  // evaluateSimulation에서도 정확히 1회로 집계되어 MIN_ROUND_TRIPS(>=3) 차단
  const allDates = Array.from({ length: 60 }, (_, i) => `2024${String(i + 1).padStart(4, '0')}`);
  const simForEval: SimulationResult = {
    genomeId: 'carry-in-genome',
    datasetKind: 'synthetic_regime_benchmark',
    frictionVersion: stdVer,
    frictionConfig: stdCfg,
    initialCapital: 10_000_000,
    finalEquity: 10_000_725,
    warmupBars: 20,
    evalStartIndex: 20,
    dates: allDates,
    evalDates: allDates.slice(20),
    equityCurve: Array.from({ length: 60 }, () => 10_000_000),
    dailyReturns: Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.001 : -0.0002)),
    exposureSeries: Array.from({ length: 40 }, () => 0.3),
    trades: carryInPlusOneFresh,
    episodePnls: [500, 300],
    guardrailTriggers: [],
    blockedByPriceLimit: 0,
    cappedByAdvParticipation: 0,
    totalCommission: 50,
    totalTax: 0,
    totalSlippage: 25,
    totalCost: 75,
    evalTotalCommission: 40,
    evalTotalTax: 0,
    evalTotalSlippage: 20,
    evalTotalCost: 60,
    ruinBreached: false,
    invariantsVerified: true,
    parityMode: false,
  };
  const ev = evaluateSimulation(simForEval);
  assert.equal(ev.metrics.independentRoundTrips, 1);
  assert.equal(ev.hardGatesPassed, false);
  assert.ok(ev.gateFailures.includes('MIN_ROUND_TRIPS'));
});

test('[2차 회귀 #6 Astra M4 + Opus m4] datasetSha는 항상 실데이터 OHLCV 재계산·대조하여 위조(deadbeef) 및 1봉 volume 변조를 즉시 차단한다', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r2-m4-sha-verify',
    tradingDays: 220,
    startDate: '20220103',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.basic,
  });

  // 정상 유니버스는 재계산 해시와 일치
  assert.equal(computeUniverseDatasetSha(synth), synth.datasetSha);

  // 1) 위조 해시 'deadbeef' 주입 -> 즉시 Error
  const forgedShaUniverse: UniverseSeries = { ...synth, datasetSha: 'deadbeef' };
  assert.throws(() => computeUniverseDatasetSha(forgedShaUniverse), /datasetSha 무결성 불일치/);
  assert.throws(
    () =>
      induceGuardrails(forgedShaUniverse, genome, {
        initialCapital: 10_000_000,
        maxTrials: 8,
        bootstrapB: 40,
      }),
    /datasetSha 무결성 불일치/,
  );

  // 2) 기존 유효 datasetSha를 유지한 채 단 1봉 volume +1 변조 -> 즉시 Error
  const volumeTampered: UniverseSeries = {
    ...synth,
    assets: synth.assets.map((a, idx) =>
      idx === 0
        ? {
            ...a,
            bars: a.bars.map((b, bi) => (bi === 50 ? { ...b, volume: b.volume + 1 } : b)),
          }
        : a,
    ),
  };
  assert.throws(() => computeUniverseDatasetSha(volumeTampered), /datasetSha 무결성 불일치/);
  assert.throws(
    () =>
      induceGuardrails(volumeTampered, genome, {
        initialCapital: 10_000_000,
        maxTrials: 8,
        bootstrapB: 40,
      }),
    /datasetSha 무결성 불일치/,
  );
});

test('[2차 회귀 #7 Astra M5] induceGuardrails maxTrials 상한 엄격 준수(조용한 10 상향 금지 · 예산 미달/비정수 INSUFFICIENT_TRIAL_BUDGET 거부)', () => {
  const trainA = createTrainBenchmarkUniverse();
  const baseGenome = fromLegacyStrategy({
    code: trainA.assets[4].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });

  // 1) 비유한/비정수/최소 예산 미달 maxTrials -> INSUFFICIENT_TRIAL_BUDGET 명시 거부, trialsConsumed === 0
  for (const badMax of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 2.5, 1, 2, 3]) {
    const rejected = induceGuardrails(trainA, baseGenome, {
      initialCapital: 10_000_000,
      maxTrials: badMax,
      bootstrapB: 40,
      minTrainBars: 400,
      testBars: 120,
      purgeBars: 5,
      embargoBars: 5,
    });
    assert.equal(rejected.status, 'INSUFFICIENT_TRIAL_BUDGET', `maxTrials=${String(badMax)} 거부`);
    assert.equal(rejected.trialsConsumed, 0);
    assert.equal(rejected.candidateRulesTested, 0);
  }

  // 2) maxTrials = 5 및 7(10 미만 유효 예산) -> 내부에서 10으로 올리지 않고 trialsConsumed <= maxTrials 엄격 준수
  for (const cap of [5, 7]) {
    const res = induceGuardrails(trainA, baseGenome, {
      initialCapital: 10_000_000,
      seed: `r2-m5-cap-${cap}`,
      maxTrials: cap,
      maxRules: 3,
      bootstrapB: 40,
      minTrainBars: 400,
      testBars: 120,
      purgeBars: 5,
      embargoBars: 5,
    });
    assert.equal(res.status, 'ok');
    assert.ok(res.trialsConsumed > 0 && res.trialsConsumed <= cap, `trialsConsumed(${res.trialsConsumed}) <= ${cap}`);
  }
});

test('[2차 회귀 #8 Astra M6] volatility_breakout과 execution.timing 정합성(intraday_breakout 전용, next_open/next_close 거부)', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r2-m6-vb-timing',
    tradingDays: 120,
    startDate: '20230102',
  });
  const vbBase = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.volatility_breakout.presets.basic,
  });
  assert.equal(vbBase.execution.timing, 'intraday_breakout');
  assert.equal(validateStrategyGenome(vbBase).ok, true);

  const vbNextOpen = patchGenome(vbBase, { execution: { timing: 'next_open' } });
  const vbNextClose = patchGenome(vbBase, { execution: { timing: 'next_close' } });
  assert.equal(validateStrategyGenome(vbNextOpen).ok, false);
  assert.equal(validateStrategyGenome(vbNextClose).ok, false);
  assert.throws(
    () => simulateStrategy(synth, vbNextOpen, { initialCapital: 10_000_000 }),
    /유효하지 않은 전략 게놈/,
  );
  assert.throws(
    () => simulateStrategy(synth, vbNextClose, { initialCapital: 10_000_000 }),
    /유효하지 않은 전략 게놈/,
  );

  // 반대로 비-변동성돌파 신호에 intraday_breakout 지정도 거부
  const maIntraday = patchGenome(
    fromLegacyStrategy({
      code: synth.assets[0].code,
      rule: STRATEGY_CATALOG.ma_crossover.presets.basic,
    }),
    { execution: { timing: 'intraday_breakout' } },
  );
  assert.equal(validateStrategyGenome(maIntraday).ok, false);
});

test('[2차 회귀 #10 Opus m2] 활성 regime_block 가드레일의 벤치마크 누락/미존재 시 Fail-Closed Error를 던진다', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r2-m2-regime-bench',
    tradingDays: 160,
    startDate: '20230102',
  });
  const base = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.basic,
  });
  const activeRegimeGenome = patchGenome(base, {
    risk: {
      unconstrained: false,
      rules: [
        {
          kind: 'regime_block',
          params: { trendMaPeriod: 40, volLookback: 20, maxAnnualVolPct: 30 },
          provenance: { origin: 'manual_preset' },
        },
      ],
    },
  });

  // 1) benchmarkCode 미지정 -> 즉시 Error
  const noBenchUniverse: UniverseSeries = { ...synth, benchmarkCode: undefined };
  assert.throws(
    () => simulateStrategy(noBenchUniverse, activeRegimeGenome, { initialCapital: 10_000_000 }),
    /benchmarkCode/,
  );

  // 2) 유니버스에 존재하지 않는 benchmarkCode -> 즉시 Error
  const missingBenchUniverse: UniverseSeries = { ...synth, benchmarkCode: '999999' };
  assert.throws(
    () => simulateStrategy(missingBenchUniverse, activeRegimeGenome, { initialCapital: 10_000_000 }),
    /벤치마크 종목/,
  );

  // 3) unconstrained: true(가드레일 비활성) 시에는 기존대로 정상 우회
  const unconstrainedGenome = patchGenome(activeRegimeGenome, {
    risk: { unconstrained: true, rules: activeRegimeGenome.risk.rules },
  });
  const bypassSim = simulateStrategy(noBenchUniverse, unconstrainedGenome, {
    initialCapital: 10_000_000,
  });
  assert.equal(bypassSim.invariantsVerified, true);
  assert.equal(bypassSim.guardrailTriggers.length, 0);
});

test('[2차 회귀 #11 Opus m3] rawExecutionEvidence 최소 표본 수(Math.min(10, count) · 미제공 시 10건) 및 evalTrades 실대조 위조 차단', () => {
  const ev10 = makeValidRawExecutionEvidence(10);
  const evalTrades10: ExecutionTradeRef[] = ev10.samples.map((s) => ({
    date: s.date,
    code: s.code,
    side: s.side,
    qty: s.qty,
  }));

  // 1) 1건 자기신고 위조(evalTradeCount/evalTrades 미제공 시 최소 10건 미만) -> 거부
  const oneSampleRes = verifyRawExecutionEvidence({ samples: [ev10.samples[0]] });
  assert.equal(oneSampleRes.passed, false);
  assert.equal(oneSampleRes.requiredSamples, 10);

  // 2) 동일 표본 10회 복사 붙여넣기 위조 -> 고유 표본 수 부족 거부
  const dup10Res = verifyRawExecutionEvidence({
    samples: Array.from({ length: 10 }, () => ({ ...ev10.samples[0] })),
  });
  assert.equal(dup10Res.passed, false);

  // 3) evalTradeCount = 0 또는 evalTrades = [] -> 0건 불가 거부
  assert.equal(verifyRawExecutionEvidence(ev10, { evalTradeCount: 0 }).passed, false);
  assert.equal(verifyRawExecutionEvidence(ev10, { evalTrades: [] }).passed, false);

  // 4) 평가 체결 5건인 경우 Math.min(10, 5) = 5건 전부 일치 시 통과, 1건이라도 가짜 표본이면 거부
  const ev5 = makeValidRawExecutionEvidence(5);
  const trades5: ExecutionTradeRef[] = ev5.samples.map((s) => ({
    date: s.date,
    code: s.code,
    side: s.side,
    qty: s.qty,
  }));
  const pass5 = verifyRawExecutionEvidence(ev5, { evalTrades: trades5 });
  assert.equal(pass5.passed, true);
  assert.equal(pass5.requiredSamples, 5);
  assert.equal(pass5.matchedEvalTradeCount, 5);

  // 4건만 제출 시 부족 거부
  assert.equal(
    verifyRawExecutionEvidence({ samples: ev5.samples.slice(0, 4) }, { evalTrades: trades5 }).passed,
    false,
  );

  // 5건 중 1건을 평가 체결에 없는 날짜로 위조 -> 거부
  const forged5 = {
    samples: [
      ...ev5.samples.slice(0, 4),
      { ...ev5.samples[4], date: '20991231' },
    ],
  };
  const forged5Res = verifyRawExecutionEvidence(forged5, { evalTrades: trades5 });
  assert.equal(forged5Res.passed, false);
  assert.ok(forged5Res.failures.some((m) => m.includes('evalTrades')));

  // 5) PromotionGuard 통합 검증: evalTrades 대조 실패 시 MISSING_RAW_EXECUTION_BASIS 거부
  const promoWithMismatch = evaluatePromotionGuard({
    datasetKind: 'observed_daily_adjusted',
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    rawExecutionEvidence: { samples: [ev10.samples[0]] },
    evalTrades: evalTrades10,
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.96,
    nBudget: 10,
    nCumulative: 30,
    oosPositiveFoldRatio: 0.75,
    independentRoundTrips: 20,
    distinctTradeDays: 25,
    timeWeightedExposure: 0.35,
    stress2xExpectedReturnPct: 3.5,
  });
  assert.equal(promoWithMismatch.eligible, false);
  assert.ok(promoWithMismatch.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  const consistentPromo20 = makeConsistentPromotionExecutionFixture(20, 25, 10);
  const promoWithFullMatch = evaluatePromotionGuard({
    datasetKind: 'observed_daily_adjusted',
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    ...consistentPromo20,
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.96,
    nBudget: 10,
    nCumulative: 30,
    oosPositiveFoldRatio: 0.75,
    independentRoundTrips: 20,
    distinctTradeDays: 25,
    timeWeightedExposure: 0.35,
    stress2xExpectedReturnPct: 3.5,
  });
  assert.equal(promoWithFullMatch.eligible, true);
  assert.equal(promoWithFullMatch.rawExecutionVerification.matchedEvalTradeCount, 10);
});

test('[2차 회귀 #12 Opus m5] TradeRecord[] 기반 독립 shadow 원장 재검산: price/qty/cost.commission 변조 시 verifySpotLedgerInvariants false 및 INVARIANT_VIOLATION totalScore 0', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r2-m5-shadow-replay',
    tradingDays: 260,
    startDate: '20220103',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const cleanSim = simulateStrategy(synth, genome, { initialCapital: 10_000_000 });
  assert.equal(cleanSim.invariantsVerified, true);
  assert.ok(cleanSim.trades.length >= 2);
  assert.equal(verifySpotLedgerInvariants(cleanSim).ok, true);
  assert.equal(evaluateSimulation(cleanSim).hardGatesPassed, true);

  const assertTamperCaught = (tampered: SimulationResult, label: string) => {
    const check = verifySpotLedgerInvariants(tampered);
    assert.equal(check.ok, false, `${label}: verifySpotLedgerInvariants는 false여야 합니다.`);
    const ev = evaluateSimulation(tampered);
    assert.equal(ev.hardGatesPassed, false, `${label}: hardGatesPassed === false`);
    assert.ok(ev.gateFailures.includes('INVARIANT_VIOLATION'), `${label}: INVARIANT_VIOLATION 포함`);
    assert.equal(ev.totalScore, 0, `${label}: totalScore === 0`);
    assert.equal(ev.deterministicScore, 0);
    assert.deepEqual(Object.values(ev.metricVector), [0, 0, 0, 0, 0, 0]);
  };

  // 1) TradeRecord fillPrice 1건 변조
  const priceTampered = structuredClone(cleanSim);
  priceTampered.trades[0].fillPrice += 100;
  assertTamperCaught(priceTampered, 'fillPrice 단건 변조');

  // 2) fillPrice + notional 동시 변조(최종 현금/자본 shadow replay가 불일치 적발)
  const priceAndNotionalTampered = structuredClone(cleanSim);
  priceAndNotionalTampered.trades[0].fillPrice += 100;
  priceAndNotionalTampered.trades[0].notional =
    priceAndNotionalTampered.trades[0].fillPrice * priceAndNotionalTampered.trades[0].qty;
  assertTamperCaught(priceAndNotionalTampered, 'fillPrice+notional 동시 변조');

  // 3) TradeRecord qty 1건 변조
  const qtyTampered = structuredClone(cleanSim);
  qtyTampered.trades[0].qty += 1;
  assertTamperCaught(qtyTampered, 'qty 단건 변조');

  // 4) TradeRecord cost.commission 1건 변조
  const commTampered = structuredClone(cleanSim);
  commTampered.trades[0].cost.commission += 500;
  assertTamperCaught(commTampered, 'cost.commission 단건 변조');

  // 5) cost.commission + 모든 합계 필드 동시 변조(최종 현금/자본 shadow replay가 불일치 적발)
  const commSyncTampered = structuredClone(cleanSim);
  commSyncTampered.trades[0].cost.commission += 500;
  commSyncTampered.trades[0].cost.totalCost += 500;
  commSyncTampered.totalCommission += 500;
  commSyncTampered.totalCost += 500;
  if (commSyncTampered.trades[0].bar >= commSyncTampered.evalStartIndex) {
    commSyncTampered.evalTotalCommission += 500;
    commSyncTampered.evalTotalCost += 500;
  }
  assertTamperCaught(commSyncTampered, 'cost.commission+합계 동시 변조');
});

// ============================================================================
// 3차 재감사 최종 초미니 핀셋 보완 4건(Astra R3 B1 · M1 · M2 · M3) 전 반례 회귀 테스트
// ============================================================================

test('[3차 회귀 #1 Astra R3 B1] evaluatePromotionGuard evalTrades 필수화 · 최소 실대조 표본 강제 · 자기신고 모순 차단', () => {
  const validFixture = makeConsistentPromotionExecutionFixture(20, 25, 10);
  const passingBase = {
    datasetKind: 'observed_daily_adjusted' as const,
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    ...validFixture,
    forwardExecutionVerification: {
      passed: true,
      source: 'kis_vts_broker_executions' as const,
      verifiedExecutions: 10,
      requiredExecutions: 10,
      brokerMatchedCount: 10,
      forwardPaperSettlementCount: 0,
      forwardPaperChainValid: false,
      failures: [],
    },
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.96,
    nBudget: 10,
    nCumulative: 30,
    oosPositiveFoldRatio: 0.75,
    independentRoundTrips: 20,
    distinctTradeDays: 25,
    timeWeightedExposure: 0.35,
    stress2xExpectedReturnPct: 3.5,
  };

  // 0) 일관된 evalTrades + 10건 실대조 표본 -> 정상 승격 통과 유지
  const okVerdict = evaluatePromotionGuard(passingBase);
  assert.equal(okVerdict.eligible, true);
  assert.equal(okVerdict.recommendedStage, 'paper_probation');
  assert.equal(okVerdict.rawExecutionVerification.passed, true);
  assert.equal(okVerdict.rawExecutionVerification.matchedEvalTradeCount, 10);

  // 1) 보고된 핵심 우회 반례: independentRoundTrips=20, distinctTradeDays=25, evalTradeCount=1,
  //    매수 표본 1건, evalTrades 생략 조합 -> 대조 0건 통과 불가, 반드시 MISSING_RAW_EXECUTION_BASIS 거부
  const singleBuySample = validFixture.rawExecutionEvidence.samples.find((s) => s.side === 'buy')!;
  assert.ok(singleBuySample !== undefined);
  const bypassNoEvalTrades = evaluatePromotionGuard({
    ...passingBase,
    evalTrades: undefined,
    evalTradeCount: 1,
    rawExecutionEvidence: { samples: [singleBuySample] },
    independentRoundTrips: 20,
    distinctTradeDays: 25,
  });
  assert.equal(bypassNoEvalTrades.eligible, false);
  assert.equal(bypassNoEvalTrades.recommendedStage, 'research');
  assert.ok(bypassNoEvalTrades.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  assert.equal(bypassNoEvalTrades.rawExecutionVerification.passed, false);
  assert.equal(bypassNoEvalTrades.rawExecutionVerification.matchedEvalTradeCount, 0);

  // 2) 10건 유효 표본이 있더라도 evalTrades 생략 또는 빈 배열이면 즉시 거부(verifyRawExecutionEvidence 포함)
  const directNoTrades = verifyRawExecutionEvidence(validFixture.rawExecutionEvidence);
  assert.equal(directNoTrades.passed, false);
  assert.equal(directNoTrades.matchedEvalTradeCount, 0);

  const missingEvalTrades = evaluatePromotionGuard({
    ...passingBase,
    evalTrades: undefined,
    evalTradeCount: undefined,
  });
  assert.equal(missingEvalTrades.eligible, false);
  assert.ok(missingEvalTrades.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  const emptyEvalTrades = evaluatePromotionGuard({
    ...passingBase,
    evalTrades: [],
    evalTradeCount: undefined,
  });
  assert.equal(emptyEvalTrades.eligible, false);
  assert.ok(emptyEvalTrades.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 3) 자기신고 모순 #1: evalTrades.length < independentRoundTrips * 2 (20건 체결로 20회 왕복 주장)
  const smallFixture = makeConsistentPromotionExecutionFixture(10, 20, 10);
  const contradictionRoundTrips = evaluatePromotionGuard({
    ...passingBase,
    ...smallFixture, // 20건 체결, 20거래일, 10건 실대조 일치
    independentRoundTrips: 20, // 최소 40건 필요 -> 모순
    distinctTradeDays: 20,
  });
  assert.equal(contradictionRoundTrips.eligible, false);
  assert.ok(contradictionRoundTrips.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 4) 자기신고 모순 #2: evalDistinctTradeDays < distinctTradeDays (15일 체결로 25거래일 주장)
  const fewerDaysFixture = makeConsistentPromotionExecutionFixture(20, 15, 10);
  const contradictionDays = evaluatePromotionGuard({
    ...passingBase,
    ...fewerDaysFixture, // 40건 체결, 고유 거래일 15일
    independentRoundTrips: 20,
    distinctTradeDays: 25,
  });
  assert.equal(contradictionDays.eligible, false);
  assert.ok(contradictionDays.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 5) 자기신고 모순 #3: evalDistinctTradeDays < minTradeDays(10) (40건 체결이나 고유 거래일 8일)
  const lowDaysFixture = makeConsistentPromotionExecutionFixture(20, 8, 10);
  const underMinDays = evaluatePromotionGuard({
    ...passingBase,
    ...lowDaysFixture, // 40건 체결, 고유 거래일 8일
    independentRoundTrips: 20,
    distinctTradeDays: 25,
  });
  assert.equal(underMinDays.eligible, false);
  assert.ok(underMinDays.reasons.includes('MIN_TRADE_DAYS'));
  assert.ok(underMinDays.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 6) 자기신고 모순 #4: evalTradeCount !== evalTrades.length (40건인데 1 또는 39 또는 41 보고)
  for (const wrongCount of [1, 39, 41]) {
    const mismatchCount = evaluatePromotionGuard({
      ...passingBase,
      evalTradeCount: wrongCount,
    });
    assert.equal(mismatchCount.eligible, false, `evalTradeCount=${wrongCount} 불일치 거부`);
    assert.ok(mismatchCount.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  }

  // 7) 자기신고 모순 #5: 매수 35건 + 매도 5건 = 40건으로 independentRoundTrips=20 주장(매도 부족)
  const skewedEvalTrades: ExecutionTradeRef[] = validFixture.evalTrades.map((tr, idx) => ({
    ...tr,
    side: idx < 35 ? 'buy' : 'sell',
  }));
  const skewedSamples = skewedEvalTrades.slice(0, 10).map((tr, idx) => {
    const isEtf = tr.code === '069500';
    const rawPrice = isEtf ? 36_400 + idx * 5 : 75_000 + idx * 100;
    const prevRawClose = isEtf ? 36_200 + idx * 5 : 74_800 + idx * 100;
    const qty = tr.qty;
    return {
      date: tr.date,
      code: tr.code,
      side: tr.side,
      isEtf,
      rawPrice,
      adjustedPrice: rawPrice,
      adjustmentFactor: 1,
      prevRawClose,
      qty,
      reportedSellTax: tr.side === 'sell' ? calcSellTax(rawPrice * qty, isEtf) : 0,
    };
  });
  const skewedVerdict = evaluatePromotionGuard({
    ...passingBase,
    evalTrades: skewedEvalTrades,
    evalTradeCount: skewedEvalTrades.length,
    rawExecutionEvidence: { samples: skewedSamples },
    independentRoundTrips: 20,
    distinctTradeDays: 25,
  });
  assert.equal(skewedVerdict.eligible, false);
  assert.ok(skewedVerdict.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
});

test('[3차 회귀 #2 Astra R3 M1] advLookback !== 20(60일 포함) FRICTION_RELAXED 차단 및 ADV20 절대 상한 병행 강제', () => {
  // 1) isFrictionRelaxed: 20일 외 모든 값(작은 값 및 21, 30, 60, 120 등 큰 값 모두) 차단
  for (const nonStdLb of [1, 10, 19, 21, 30, 60, 120]) {
    const cfg = { ...DEFAULT_FRICTION_CONFIG, advLookback: nonStdLb };
    const check = isFrictionRelaxed(cfg, computeFrictionVersion(cfg));
    assert.equal(check.relaxed, true, `advLookback=${nonStdLb}는 FRICTION_RELAXED여야 합니다.`);
  }
  assert.equal(
    isFrictionRelaxed(DEFAULT_FRICTION_CONFIG, computeFrictionVersion(DEFAULT_FRICTION_CONFIG)).relaxed,
    false,
  );

  // 2) 유동성 급감 시나리오: 초기 50봉 일 거래대금 5억 원, 최근 20봉(bar 50..69) 일 거래량 9주(~9만 원 -> ADV20 20% 상한 ~18,000원)
  //    advLookback: 60 지정 시 ADV60 20% 상한은 수천만 원이지만, B군 시뮬레이터는 항상 Math.min(advCustom, adv20)을 강제해야 함!
  const dates: string[] = [];
  const cursor = new Date(Date.UTC(2024, 0, 2));
  while (dates.length < 90) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      dates.push(
        `${cursor.getUTCFullYear()}${String(cursor.getUTCMonth() + 1).padStart(2, '0')}${String(cursor.getUTCDate()).padStart(2, '0')}`,
      );
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const collapseBars: Bar[] = [];
  for (let i = 0; i < 90; i++) {
    let px = 10_000;
    let vol = 50_000; // 초기 50봉 고유동성(일 5억 원)
    if (i < 50) {
      px = 10_000 - i * 10; // 하락세 유지로 bar 50 이전 진입 없음
      vol = 50_000;
    } else if (i < 65) {
      px = 9_500;
      vol = 9; // 초저유동성 급감 구간 시작
    } else if (i < 69) {
      px = 9_500 - (i - 64) * 100; // 9400, 9300, 9200, 9100
      vol = 9;
    } else if (i === 69) {
      px = 10_500; // bar 69 종가 급반등 -> SMA2 > SMA5 상향 돌파, bar 70 매수 발생!
      vol = 9;
    } else {
      px = 10_500;
      vol = 9;
    }
    collapseBars.push({
      date: dates[i],
      open: px,
      high: px + 50,
      low: px - 50,
      close: px,
      volume: vol,
    });
  }

  const fastCross = fromLegacyStrategy({
    code: '900001',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 5 },
  });
  const adv60Sim = simulateStrategy(wrapSingleUniverse('900001', collapseBars, false), fastCross, {
    initialCapital: 20_000_000,
    friction: { advLookback: 60 },
  });
  assert.equal(adv60Sim.invariantsVerified, true);
  const collapseTrades = adv60Sim.trades.filter((tr) => tr.bar >= 70);
  assert.ok(collapseTrades.length >= 1, '유동성 급감 봉(bar >= 70)에 최소 1건 체결이 발생해야 합니다.');

  const adv20 = rollingAdvSeries(collapseBars, 20);
  const adv60 = rollingAdvSeries(collapseBars, 60);
  assert.ok(adv60[69] > adv20[69] * 100, 'ADV60이 ADV20보다 100배 이상 부풀려진 상황 확인');
  for (const tr of adv60Sim.trades) {
    const barAdv20 = adv20[tr.bar - 1];
    assert.ok(
      Number.isFinite(barAdv20) && tr.notional <= barAdv20 * 0.2 + 1e-6,
      `advLookback=60이어도 체결 대금(${tr.notional})이 ADV20 20% 상한(${barAdv20 * 0.2})을 절대 초과해서는 안 됩니다.`,
    );
  }

  // 3) evaluateSimulation에서도 advLookback: 60은 FRICTION_RELAXED 및 totalScore: 0 거부
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r3-m1-adv60-eval',
    tradingDays: 260,
    startDate: '20220103',
  });
  const stdGenome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const sim60Full = simulateStrategy(synth, stdGenome, {
    initialCapital: 10_000_000,
    friction: { advLookback: 60 },
  });
  const eval60 = evaluateSimulation(sim60Full);
  assert.equal(eval60.hardGatesPassed, false);
  assert.ok(eval60.gateFailures.includes('FRICTION_RELAXED'));
  assert.equal(eval60.totalScore, 0);
  assert.equal(eval60.deterministicScore, 0);
  assert.deepEqual(Object.values(eval60.metricVector), [0, 0, 0, 0, 0, 0]);
});

test('[3차 회귀 #3 Astra R3 M2] 매도 TradeRecord.realizedPnl 변조 시 verifySpotLedgerInvariants false 및 INVARIANT_VIOLATION totalScore 0 차단', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r3-m2-realized-pnl-tamper',
    tradingDays: 260,
    startDate: '20220103',
  });
  const genome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
  });
  const cleanSim = simulateStrategy(synth, genome, { initialCapital: 10_000_000 });
  const cleanEval = evaluateSimulation(cleanSim);
  assert.equal(cleanSim.invariantsVerified, true);
  assert.equal(verifySpotLedgerInvariants(cleanSim).ok, true);
  assert.equal(cleanEval.hardGatesPassed, true);

  const sellIdx = cleanSim.trades.findIndex((t) => t.side === 'sell');
  const buyIdx = cleanSim.trades.findIndex((t) => t.side === 'buy');
  assert.ok(sellIdx >= 0 && buyIdx >= 0, '매수·매도 체결이 모두 존재해야 합니다.');

  const assertPnlTamperBlocked = (tampered: SimulationResult, label: string) => {
    const check = verifySpotLedgerInvariants(tampered);
    assert.equal(check.ok, false, `${label}: verifySpotLedgerInvariants === false`);
    const ev = evaluateSimulation(tampered);
    assert.equal(ev.hardGatesPassed, false, `${label}: hardGatesPassed === false`);
    assert.ok(ev.gateFailures.includes('INVARIANT_VIOLATION'), `${label}: INVARIANT_VIOLATION 포함`);
    assert.equal(ev.totalScore, 0, `${label}: totalScore === 0`);
    assert.equal(ev.deterministicScore, 0, `${label}: deterministicScore === 0`);
    assert.deepEqual(Object.values(ev.metricVector), [0, 0, 0, 0, 0, 0], `${label}: 6키 모두 0`);
    // 변조된 trade.realizedPnl이 지표(승률·총이익)를 조작하지 못함을 추가 확인
    assert.equal(ev.metrics.winRate, cleanEval.metrics.winRate, `${label}: 독립 재생 승률 불변`);
    assert.ok(
      Math.abs(ev.metrics.grossProfit - cleanEval.metrics.grossProfit) < 1e-6,
      `${label}: 독립 재생 grossProfit 불변`,
    );
  };

  // 1) 매도 1건의 realizedPnl만 대폭 부풀리기 변조
  const inflatedPnl = structuredClone(cleanSim);
  inflatedPnl.trades[sellIdx].realizedPnl = (inflatedPnl.trades[sellIdx].realizedPnl ?? 0) + 5_000_000;
  assertPnlTamperBlocked(inflatedPnl, '매도 realizedPnl +500만원 변조');

  // 2) 허용 오차(1e-2) 미세 초과 변조(+0.05원)
  const smallDeltaPnl = structuredClone(cleanSim);
  smallDeltaPnl.trades[sellIdx].realizedPnl = (smallDeltaPnl.trades[sellIdx].realizedPnl ?? 0) + 0.05;
  assertPnlTamperBlocked(smallDeltaPnl, '매도 realizedPnl +0.05원 변조');

  // 3) 매도 realizedPnl 삭제(undefined)
  const missingPnl = structuredClone(cleanSim);
  delete missingPnl.trades[sellIdx].realizedPnl;
  assertPnlTamperBlocked(missingPnl, '매도 realizedPnl 삭제');

  // 4) 매도 realizedPnl에 NaN 주입
  const nanPnl = structuredClone(cleanSim);
  nanPnl.trades[sellIdx].realizedPnl = Number.NaN;
  assertPnlTamperBlocked(nanPnl, '매도 realizedPnl NaN 주입');

  // 5) 매수 거래에 realizedPnl 임의 주입
  const buyWithPnl = structuredClone(cleanSim);
  buyWithPnl.trades[buyIdx].realizedPnl = 1_000_000;
  assertPnlTamperBlocked(buyWithPnl, '매수 realizedPnl 임의 주입');
});

test('[3차 회귀 #4 Astra R3 M3] 유효한 volatility_breakout 게놈에 비호환 parityExecution(open/close) 전달 시 명시적 Error를 던진다', () => {
  const synth = generateSyntheticBenchmarkUniverse({
    seed: 'r3-m3-vb-parity-exec',
    tradingDays: 120,
    startDate: '20230102',
  });
  const vbGenome = fromLegacyStrategy({
    code: synth.assets[0].code,
    rule: STRATEGY_CATALOG.volatility_breakout.presets.basic,
  });
  assert.equal(validateStrategyGenome(vbGenome).ok, true);
  assert.equal(vbGenome.execution.timing, 'intraday_breakout');

  // parityExecution: 'open' 및 'close' (parityMode true/false 모두) 조용한 0거래 대신 즉시 예외
  assert.throws(
    () =>
      simulateStrategy(synth, vbGenome, {
        initialCapital: 10_000_000,
        parityMode: true,
        parityExecution: 'open',
      }),
    /volatility_breakout|parityExecution/,
  );
  assert.throws(
    () =>
      simulateStrategy(synth, vbGenome, {
        initialCapital: 10_000_000,
        parityMode: true,
        parityExecution: 'close',
      }),
    /volatility_breakout|parityExecution/,
  );
  assert.throws(
    () =>
      simulateStrategy(synth, vbGenome, {
        initialCapital: 10_000_000,
        parityExecution: 'open',
      }),
    /volatility_breakout|parityExecution/,
  );
  assert.throws(
    () =>
      simulateStrategy(synth, vbGenome, {
        initialCapital: 10_000_000,
        parityExecution: 'close',
      }),
    /volatility_breakout|parityExecution/,
  );

  // parityExecution 미지정 parityMode: true는 정상 장중 돌파 체결 유지
  const validParityVb = simulateStrategy(synth, vbGenome, {
    initialCapital: 10_000_000,
    parityMode: true,
    parityFeeBps: 5,
    paritySlippageBps: 3,
  });
  assert.equal(validParityVb.invariantsVerified, true);
  assert.ok(validParityVb.trades.length > 0, 'parityExecution 미지정 시 volatility_breakout은 정상 체결되어야 합니다.');
});

// ============================================================================
// 4차 재감사 최종 핀셋 보완 1건(Astra R4 B1 — 분할체결 독립 왕복 실재계산) 회귀 테스트
// ============================================================================

test('[4차 회귀 #1 Astra R4 B1] PromotionGuard 분할체결 원장 독립 왕복 실재계산 · 음수 보유 · qty/initialPositions/순서 위반 전면 차단', () => {
  const buildEvidenceFromTrades = (trades: readonly ExecutionTradeRef[], sampleCount = 10): RawExecutionEvidence => {
    const picked = trades.slice(0, Math.min(sampleCount, trades.length));
    return {
      sourceId: 'r4-b1-raw-check',
      samples: picked.map((tr, idx) => {
        const isEtf = tr.code === '069500';
        const rawPrice = isEtf ? 36_400 + idx * 5 : 75_000 + idx * 100;
        const prevRawClose = isEtf ? 36_200 + idx * 5 : 74_800 + idx * 100;
        const qty = Number.isInteger(tr.qty) && tr.qty > 0 ? tr.qty : 10;
        return {
          date: tr.date,
          code: tr.code,
          side: tr.side,
          isEtf,
          rawPrice,
          adjustedPrice: rawPrice,
          adjustmentFactor: 1,
          prevRawClose,
          qty,
          reportedSellTax: tr.side === 'sell' ? calcSellTax(rawPrice * qty, isEtf) : 0,
        };
      }),
    };
  };

  const makeWeekdays = (count: number): string[] => {
    const out: string[] = [];
    const cursor = new Date(Date.UTC(2024, 0, 2));
    while (out.length < count) {
      const day = cursor.getUTCDay();
      if (day !== 0 && day !== 6) {
        const y = cursor.getUTCFullYear();
        const m = String(cursor.getUTCMonth() + 1).padStart(2, '0');
        const d = String(cursor.getUTCDate()).padStart(2, '0');
        out.push(`${y}${m}${d}`);
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return out;
  };

  const promoBase = {
    datasetKind: 'observed_daily_adjusted' as const,
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.97,
    nBudget: 10,
    nCumulative: 30,
    oosPositiveFoldRatio: 0.75,
    timeWeightedExposure: 0.35,
    stress2xExpectedReturnPct: 3.5,
  };

  // 1) Astra R4 B1 핵심 반례: 1종목(005930) 8회 분할매수 · 8회 분할청산 + 2회 추가 왕복
  //    (총 20건 체결 = 매수 10 · 매도 10, 20거래일, 실대조 표본 10건 일치, 실제 독립 왕복 3회)
  const days20 = makeWeekdays(20);
  const splitLedgerTrades: ExecutionTradeRef[] = [
    ...Array.from({ length: 8 }, (_, idx) => ({
      date: days20[idx],
      code: '005930',
      side: 'buy' as const,
      qty: 10,
      bar: idx,
    })),
    ...Array.from({ length: 8 }, (_, idx) => ({
      date: days20[8 + idx],
      code: '005930',
      side: 'sell' as const,
      qty: 10,
      bar: 8 + idx,
    })),
    { date: days20[16], code: '005930', side: 'buy', qty: 10, bar: 16 },
    { date: days20[17], code: '005930', side: 'sell', qty: 10, bar: 17 },
    { date: days20[18], code: '005930', side: 'buy', qty: 10, bar: 18 },
    { date: days20[19], code: '005930', side: 'sell', qty: 10, bar: 19 },
  ];

  // metrics.ts countIndependentRoundTrips와의 1:1 동치성 직접 확인(실제 독립 왕복 === 3)
  let simHolding = 0;
  const splitTradeRecords: TradeRecord[] = splitLedgerTrades.map((tr) => {
    simHolding += tr.side === 'buy' ? tr.qty : -tr.qty;
    return {
      bar: tr.bar!,
      date: tr.date,
      signalDate: tr.date,
      code: tr.code,
      side: tr.side,
      qty: tr.qty,
      referencePrice: 75_000,
      fillPrice: 75_000,
      notional: 75_000 * tr.qty,
      cost: {
        commission: 113,
        tax: tr.side === 'sell' ? 1_500 : 0,
        slippage: 0,
        totalCost: tr.side === 'sell' ? 1_613 : 113,
        impactBps: 0,
        spreadBps: 5,
        frictionVersion: computeFrictionVersion(DEFAULT_FRICTION_CONFIG),
      },
      reason: 'split-test',
      positionAfter: simHolding,
    };
  });
  assert.equal(countIndependentRoundTrips(splitTradeRecords, 0).independentRoundTrips, 3);

  const splitEvidence = buildEvidenceFromTrades(splitLedgerTrades, 10);

  // 1a) 실제 3회 왕복인데 independentRoundTrips: 10으로 부풀려 신고 -> 반드시 거부(불일치 + 최소 왕복 미달)
  const splitInflated = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: splitLedgerTrades,
    evalTradeCount: splitLedgerTrades.length,
    rawExecutionEvidence: splitEvidence,
    independentRoundTrips: 10,
    distinctTradeDays: 20,
  });
  assert.equal(splitInflated.rawExecutionVerification.passed, true);
  assert.equal(splitInflated.rawExecutionVerification.matchedEvalTradeCount, 10);
  assert.equal(splitInflated.eligible, false);
  assert.equal(splitInflated.recommendedStage, 'research');
  assert.ok(splitInflated.reasons.includes('MIN_ROUND_TRIPS'));
  assert.ok(splitInflated.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 1b) 정직하게 independentRoundTrips: 3으로 신고 -> 원장 정합은 통과하나 MIN_ROUND_TRIPS(10) 미달로 거부
  const splitHonest = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: splitLedgerTrades,
    evalTradeCount: splitLedgerTrades.length,
    rawExecutionEvidence: splitEvidence,
    independentRoundTrips: 3,
    distinctTradeDays: 20,
  });
  assert.equal(splitHonest.eligible, false);
  assert.ok(splitHonest.reasons.includes('MIN_ROUND_TRIPS'));
  assert.equal(splitHonest.reasons.includes('MISSING_RAW_EXECUTION_BASIS'), false);

  // 2) 최소 하한(10) 이상이더라도 재계산 값과 자기신고 값이 불일치하면 거부(12회 실제 vs 15회/10회 신고)
  const valid12 = makeConsistentPromotionExecutionFixture(12, 20, 10);
  assert.equal(
    evaluatePromotionGuard({
      ...promoBase,
      ...valid12,
      independentRoundTrips: 12,
      distinctTradeDays: 20,
    }).eligible,
    true,
  );
  for (const wrongClaim of [10, 15]) {
    const mismatchClaim = evaluatePromotionGuard({
      ...promoBase,
      ...valid12,
      independentRoundTrips: wrongClaim,
      distinctTradeDays: 20,
    });
    assert.equal(mismatchClaim.eligible, false, `실제 12회 vs 신고 ${wrongClaim}회 불일치 거부`);
    assert.ok(mismatchClaim.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  }

  // 3) initialPositions 이월 포지션: 평가창 시작 시 이미 보유 중인 잔량 청산은 신규 왕복으로 세지 않음
  const days22 = makeWeekdays(22);
  // 이월 30주 -> 추가매수 10주 -> 전량매도 40주(이월 청산 0회) + 신규 9회 왕복 = 매수 10·매도 10, 실제 독립 왕복 9회
  const carryover9Trades: ExecutionTradeRef[] = [
    { date: days22[0], code: '005930', side: 'buy', qty: 10, bar: 0 },
    { date: days22[1], code: '005930', side: 'sell', qty: 40, bar: 1 },
    ...Array.from({ length: 9 }, (_, ep) => [
      { date: days22[2 + ep * 2], code: '005930', side: 'buy' as const, qty: 10, bar: 2 + ep * 2 },
      { date: days22[3 + ep * 2], code: '005930', side: 'sell' as const, qty: 10, bar: 3 + ep * 2 },
    ]).flat(),
  ];
  const carryover9Rejected = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: carryover9Trades,
    evalTradeCount: carryover9Trades.length,
    initialPositions: { '005930': 30 },
    rawExecutionEvidence: buildEvidenceFromTrades(carryover9Trades, 10),
    independentRoundTrips: 10,
    distinctTradeDays: 20,
  });
  assert.equal(carryover9Rejected.eligible, false);
  assert.ok(carryover9Rejected.reasons.includes('MIN_ROUND_TRIPS'));
  assert.ok(carryover9Rejected.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 이월 30주 전량 청산(0회) 후 평가창 내 신규 10회 완전 왕복 -> 실제 10회, 승격 통과
  const carryover10Trades: ExecutionTradeRef[] = [
    { date: days22[0], code: '005930', side: 'sell', qty: 30, bar: 0 },
    ...Array.from({ length: 10 }, (_, ep) => [
      { date: days22[1 + ep * 2], code: '005930', side: 'buy' as const, qty: 10, bar: 1 + ep * 2 },
      { date: days22[2 + ep * 2], code: '005930', side: 'sell' as const, qty: 10, bar: 2 + ep * 2 },
    ]).flat(),
  ];
  const carryover10Ok = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: carryover10Trades,
    evalTradeCount: carryover10Trades.length,
    initialPositions: { '005930': 30 },
    rawExecutionEvidence: buildEvidenceFromTrades(carryover10Trades, 10),
    forwardExecutionVerification: {
      passed: true,
      source: 'kis_vts_broker_executions',
      verifiedExecutions: 10,
      requiredExecutions: 10,
      brokerMatchedCount: 10,
      forwardPaperSettlementCount: 0,
      forwardPaperChainValid: false,
      failures: [],
    },
    independentRoundTrips: 10,
    distinctTradeDays: 21,
  });
  assert.equal(carryover10Ok.eligible, true);
  assert.equal(carryover10Ok.recommendedStage, 'paper_probation');

  // 유효하지 않은 initialPositions -> MISSING_RAW_EXECUTION_BASIS 거부
  for (const badInit of [
    { '005930': -1 },
    { '005930': 2.5 },
    { '005930': Number.NaN },
    { '005930': Number.POSITIVE_INFINITY },
    { '': 10 },
    null as unknown as Record<string, number>,
    [] as unknown as Record<string, number>,
  ]) {
    const v = evaluatePromotionGuard({
      ...promoBase,
      ...valid12,
      initialPositions: badInit,
      independentRoundTrips: 12,
      distinctTradeDays: 20,
    });
    assert.equal(v.eligible, false, `무효 initialPositions 거부: ${String(badInit)}`);
    assert.ok(v.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  }

  // 4) 음수 보유가 발생하는 무효 매도 원장(미보유 매도 / 보유 초과 매도) -> 즉시 거부
  const sellWithoutHolding: ExecutionTradeRef[] = [
    { date: valid12.evalTrades[0].date, code: '005930', side: 'sell', qty: 10, bar: 0 },
    ...valid12.evalTrades.map((tr) => ({ ...tr, bar: (tr.bar ?? 0) + 1 })),
  ];
  const negHolding1 = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: sellWithoutHolding,
    evalTradeCount: sellWithoutHolding.length,
    rawExecutionEvidence: buildEvidenceFromTrades(sellWithoutHolding, 10),
    independentRoundTrips: 12,
    distinctTradeDays: 20,
  });
  assert.equal(negHolding1.eligible, false);
  assert.ok(negHolding1.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  const oversellTrades: ExecutionTradeRef[] = valid12.evalTrades.map((tr, idx) =>
    idx === 1 ? { ...tr, qty: tr.qty + 1 } : tr,
  );
  const negHolding2 = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: oversellTrades,
    evalTradeCount: oversellTrades.length,
    rawExecutionEvidence: buildEvidenceFromTrades(oversellTrades, 10),
    independentRoundTrips: 12,
    distinctTradeDays: 20,
  });
  assert.equal(negHolding2.eligible, false);
  assert.ok(negHolding2.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 5) qty 누락 · 0 · 음수 · 비정수 · NaN · Infinity · 문자열 -> 즉시 거부
  for (const badQty of [
    undefined,
    0,
    -5,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '10',
  ] as unknown[]) {
    const badQtyTrades = valid12.evalTrades.map((tr, idx) =>
      idx === 0 ? ({ ...tr, qty: badQty } as unknown as ExecutionTradeRef) : tr,
    );
    const v = evaluatePromotionGuard({
      ...promoBase,
      evalTrades: badQtyTrades,
      evalTradeCount: badQtyTrades.length,
      rawExecutionEvidence: valid12.rawExecutionEvidence,
      independentRoundTrips: 12,
      distinctTradeDays: 20,
    });
    assert.equal(v.eligible, false, `무효 qty=${String(badQty)} 거부`);
    assert.ok(v.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  }

  // 6) 원장 순서 위반(date 역전, bar 역전, bar 음수/비정수/NaN) -> 즉시 거부
  const reversedDateTrades = valid12.evalTrades.map((tr) => ({ ...tr }));
  const tmpDate = reversedDateTrades[2].date;
  reversedDateTrades[2].date = reversedDateTrades[4].date;
  reversedDateTrades[4].date = tmpDate;
  const badDateOrder = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: reversedDateTrades,
    evalTradeCount: reversedDateTrades.length,
    rawExecutionEvidence: buildEvidenceFromTrades(reversedDateTrades, 10),
    independentRoundTrips: 12,
    distinctTradeDays: 20,
  });
  assert.equal(badDateOrder.eligible, false);
  assert.ok(badDateOrder.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  const reversedBarTrades = valid12.evalTrades.map((tr, idx) => ({
    ...tr,
    bar: idx === 0 ? 5 : idx === 1 ? 4 : 5 + idx,
  }));
  const badBarOrder = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: reversedBarTrades,
    evalTradeCount: reversedBarTrades.length,
    rawExecutionEvidence: valid12.rawExecutionEvidence,
    independentRoundTrips: 12,
    distinctTradeDays: 20,
  });
  assert.equal(badBarOrder.eligible, false);
  assert.ok(badBarOrder.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  for (const badBar of [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY] as unknown[]) {
    const badBarTrades = valid12.evalTrades.map((tr, idx) =>
      idx === 0 ? ({ ...tr, bar: badBar } as unknown as ExecutionTradeRef) : tr,
    );
    const v = evaluatePromotionGuard({
      ...promoBase,
      evalTrades: badBarTrades,
      evalTradeCount: badBarTrades.length,
      rawExecutionEvidence: valid12.rawExecutionEvidence,
      independentRoundTrips: 12,
      distinctTradeDays: 20,
    });
    assert.equal(v.eligible, false, `무효 bar=${String(badBar)} 거부`);
    assert.ok(v.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  }
});

// ============================================================================
// 5차 재감사 마감 패치 1건(Astra R5 — rawExecutionEvidence 4-튜플 멀티셋 키에 qty 포함) 회귀 테스트
// ============================================================================

test('[5차 회귀 #1 Astra R5] verifyRawExecutionEvidence (date, code, side, qty) 4-튜플 멀티셋 대조 · 첫 매수 qty 변조 및 무효 sample.qty 차단', () => {
  const makeWeekdays = (count: number): string[] => {
    const out: string[] = [];
    const cursor = new Date(Date.UTC(2024, 2, 4));
    while (out.length < count) {
      const day = cursor.getUTCDay();
      if (day !== 0 && day !== 6) {
        const y = cursor.getUTCFullYear();
        const m = String(cursor.getUTCMonth() + 1).padStart(2, '0');
        const d = String(cursor.getUTCDate()).padStart(2, '0');
        out.push(`${y}${m}${d}`);
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return out;
  };

  const makeSampleFromTrade = (tr: ExecutionTradeRef, idx: number, overrideQty?: number) => {
    const isEtf = tr.code === '069500';
    const rawPrice = isEtf ? 36_400 + idx * 5 : 75_000 + idx * 100;
    const prevRawClose = isEtf ? 36_200 + idx * 5 : 74_800 + idx * 100;
    const qty = overrideQty ?? tr.qty;
    return {
      date: tr.date,
      code: tr.code,
      side: tr.side,
      isEtf,
      rawPrice,
      adjustedPrice: rawPrice,
      adjustmentFactor: 1,
      prevRawClose,
      qty,
      reportedSellTax: tr.side === 'sell' ? calcSellTax(rawPrice * qty, isEtf) : 0,
    };
  };

  const promoBase = {
    datasetKind: 'observed_daily_adjusted' as const,
    tradingDays: 800,
    trainDays: 650,
    holdoutDays: 150,
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.97,
    nBudget: 10,
    nCumulative: 30,
    oosPositiveFoldRatio: 0.75,
    independentRoundTrips: 10,
    distinctTradeDays: 20,
    timeWeightedExposure: 0.35,
    stress2xExpectedReturnPct: 3.5,
  };

  // 1) Astra R5 핵심 반례:
  //    실제 원증빙 20건은 첫 매수 qty=2, 이후 19건 전부 qty=1 (실제 보유량이 한 번도 0이 안 되어 독립 왕복 0회).
  //    공격자가 evalTrades 첫 매수만 qty=1로 변조해 독립 왕복 10회처럼 위조하더라도 4-튜플 멀티셋 대조로 즉시 차단되어야 한다.
  const days20 = makeWeekdays(20);
  const forgedEvalTrades: ExecutionTradeRef[] = Array.from({ length: 20 }, (_, idx) => ({
    date: days20[idx],
    code: '005930',
    side: idx % 2 === 0 ? 'buy' : 'sell',
    qty: 1,
    bar: idx,
  }));
  const realRawSamples20 = forgedEvalTrades.map((tr, idx) =>
    makeSampleFromTrade(tr, idx, idx === 0 ? 2 : 1),
  );

  // 1a) 20건 원증빙 전체 제출(19건 일치, 첫 1건 qty=2 vs 1 불일치) -> 반드시 거부
  const fullCheck = verifyRawExecutionEvidence(
    { sourceId: 'astra-r5-raw-20', samples: realRawSamples20 },
    { evalTrades: forgedEvalTrades, evalTradeCount: forgedEvalTrades.length },
  );
  assert.equal(fullCheck.passed, false);
  assert.equal(fullCheck.matchedEvalTradeCount, 19);
  assert.ok(fullCheck.failures.some((m) => m.includes('qty=2')));

  const forgedVerdict20 = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: forgedEvalTrades,
    evalTradeCount: forgedEvalTrades.length,
    rawExecutionEvidence: { sourceId: 'astra-r5-raw-20', samples: realRawSamples20 },
  });
  assert.equal(forgedVerdict20.eligible, false);
  assert.equal(forgedVerdict20.recommendedStage, 'research');
  assert.ok(forgedVerdict20.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  assert.equal(forgedVerdict20.rawExecutionVerification.passed, false);

  // 1b) 10건 부분 표본(첫 매수 qty=2 포함) 제출 -> 동일하게 거부
  const forgedVerdict10 = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: forgedEvalTrades,
    evalTradeCount: forgedEvalTrades.length,
    rawExecutionEvidence: { sourceId: 'astra-r5-raw-10', samples: realRawSamples20.slice(0, 10) },
  });
  assert.equal(forgedVerdict10.eligible, false);
  assert.equal(forgedVerdict10.recommendedStage, 'research');
  assert.ok(forgedVerdict10.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 1c) 대조군: 원증빙·evalTrades 모두 첫 매수 qty=1로 정합 일치(실제 10회 왕복) -> 정상 승격 통과
  const honestSamples20 = forgedEvalTrades.map((tr, idx) => makeSampleFromTrade(tr, idx));
  const honestVerdict = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: forgedEvalTrades,
    evalTradeCount: forgedEvalTrades.length,
    rawExecutionEvidence: { sourceId: 'astra-r5-honest-20', samples: honestSamples20 },
    forwardExecutionVerification: {
      passed: true,
      source: 'kis_vts_broker_executions',
      verifiedExecutions: 20,
      requiredExecutions: 10,
      brokerMatchedCount: 20,
      forwardPaperSettlementCount: 0,
      forwardPaperChainValid: false,
      failures: [],
    },
  });
  assert.equal(honestVerdict.eligible, true);
  assert.equal(honestVerdict.recommendedStage, 'paper_probation');
  assert.equal(honestVerdict.rawExecutionVerification.passed, true);
  assert.equal(honestVerdict.rawExecutionVerification.matchedEvalTradeCount, 20);

  // 2) 동일 (date, code, side)에서 수량만 다른 분할 체결(qty=1, qty=2)에 대해 qty=1 표본을 2회 중복 제출 시 멀티셋 초과 차단
  const splitSameDayTrades: ExecutionTradeRef[] = [
    { date: days20[0], code: '005930', side: 'buy', qty: 1, bar: 0 },
    { date: days20[0], code: '005930', side: 'buy', qty: 2, bar: 0 },
    { date: days20[1], code: '005930', side: 'sell', qty: 3, bar: 1 },
    ...forgedEvalTrades.slice(2).map((tr) => ({ ...tr })),
  ];
  const dupQty1Samples = [
    makeSampleFromTrade(splitSameDayTrades[0], 0, 1),
    makeSampleFromTrade(splitSameDayTrades[0], 1, 1), // qty=1 2회 제출(원장은 qty=1 1건 + qty=2 1건)
    ...splitSameDayTrades.slice(2, 10).map((tr, idx) => makeSampleFromTrade(tr, idx + 2)),
  ];
  const dupMultiplicityRes = verifyRawExecutionEvidence(
    { samples: dupQty1Samples },
    { evalTrades: splitSameDayTrades },
  );
  assert.equal(dupMultiplicityRes.passed, false);
  const dupMultiplicityVerdict = evaluatePromotionGuard({
    ...promoBase,
    evalTrades: splitSameDayTrades,
    evalTradeCount: splitSameDayTrades.length,
    rawExecutionEvidence: { samples: dupQty1Samples },
  });
  assert.equal(dupMultiplicityVerdict.eligible, false);
  assert.ok(dupMultiplicityVerdict.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 3) sample.qty 누락 · 0 · 음수 · 비정수 · NaN · Infinity · 문자열 · 비안전정수 -> 즉시 거부
  for (const badQty of [
    undefined,
    null,
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '1',
    Number.MAX_SAFE_INTEGER + 2,
  ] as unknown[]) {
    const mutatedSamples = honestSamples20.slice(0, 10).map((s, idx) =>
      idx === 0 ? ({ ...s, qty: badQty } as unknown as (typeof honestSamples20)[number]) : s,
    );
    const directRes = verifyRawExecutionEvidence(
      { samples: mutatedSamples },
      { evalTrades: forgedEvalTrades },
    );
    assert.equal(directRes.passed, false, `sample.qty=${String(badQty)} 직접 검증 거부`);

    const promoRes = evaluatePromotionGuard({
      ...promoBase,
      evalTrades: forgedEvalTrades,
      evalTradeCount: forgedEvalTrades.length,
      rawExecutionEvidence: { samples: mutatedSamples },
    });
    assert.equal(promoRes.eligible, false, `sample.qty=${String(badQty)} PromotionGuard 거부`);
    assert.ok(promoRes.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  }

  // 4) verifyRawExecutionEvidence 직접 호출 시 evalTrades[i].qty 누락/0/비정수도 즉시 거부
  for (const badTradeQty of [undefined, 0, -2, 2.5, Number.NaN, '1'] as unknown[]) {
    const badTrades = forgedEvalTrades.map((tr, idx) =>
      idx === 0 ? ({ ...tr, qty: badTradeQty } as unknown as ExecutionTradeRef) : tr,
    );
    const directTradeRes = verifyRawExecutionEvidence(
      { samples: honestSamples20.slice(0, 10) },
      { evalTrades: badTrades },
    );
    assert.equal(directTradeRes.passed, false, `evalTrades[0].qty=${String(badTradeQty)} 거부`);
  }
});
