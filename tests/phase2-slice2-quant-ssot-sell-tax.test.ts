/**
 * Phase 2 · Slice 2 (`#346`) 백엔드·퀀트 엔진 3대 SSOT 통합 회귀 테스트:
 * 1. `krxTickSize` 단일 SSOT (`shared/quant/friction.ts` ↔ `shared/paper-autopilot.ts`)
 * 2. 레거시 백테스트(`server/engine.ts` · `server/portfolio-engine.ts`) 주식 매도 증권거래세 0.20% 및 ETF 면세
 * 3. 공통 지표(`shared/indicators.ts` → `shared/quant/indicators.ts`) 단일 구현 위임 및 경계값 정합성
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { backtest, backtestDaily, backtestRules, fee } from '../server/engine.ts';
import { backtestPortfolio } from '../server/portfolio-engine.ts';
import * as legacyIndicators from '../shared/indicators.ts';
import { addDays, type StoredBar } from '../shared/market-data.ts';
import { krxTickSize as autopilotKrxTickSize, stepDownKrxTicks, stepUpKrxTicks } from '../shared/paper-autopilot.ts';
import {
  BASE_FRICTION_VERSION, DEFAULT_FRICTION_CONFIG, KR_STOCK_SELL_TAX_RATE, calcSellTax,
  computeFrictionVersion, krxTickSize as frictionKrxTickSize, resolveFrictionConfig,
} from '../shared/quant/friction.ts';
import * as quantIndex from '../shared/quant/index.ts';
import * as quantIndicators from '../shared/quant/indicators.ts';
import { STRATEGY_CATALOG } from '../shared/strategy-rules.ts';

test('SSOT #1: krxTickSize가 shared/quant/friction.ts 단일 함수로 통합되고 KRX 2023 전 구간·ETF·비유한수 경계를 보존한다', () => {
  assert.equal(autopilotKrxTickSize, frictionKrxTickSize);
  assert.equal(quantIndex.krxTickSize, frictionKrxTickSize);

  for (const [price, expected] of [
    [-50_000, 1], [-1, 1], [0, 1], [1, 1], [1_999, 1], [2_000, 5], [4_995, 5],
    [5_000, 10], [19_990, 10], [20_000, 50], [49_950, 50], [50_000, 100],
    [199_900, 100], [200_000, 500], [499_500, 500], [500_000, 1_000], [1_200_000, 1_000],
  ] as const) {
    assert.equal(frictionKrxTickSize(price, false), expected);
    assert.equal(frictionKrxTickSize(price, 'stock'), expected);
    assert.equal(frictionKrxTickSize(price), expected);
  }
  for (const [price, expected] of [[-100, 1], [0, 1], [1_999, 1], [2_000, 5], [4_995, 5], [20_000, 5], [50_000, 5], [500_000, 5]] as const) {
    assert.equal(frictionKrxTickSize(price, true), expected);
    assert.equal(frictionKrxTickSize(price, 'etf'), expected);
  }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    for (const arg of [false, true, 'stock', 'etf'] as const) assert.equal(frictionKrxTickSize(bad, arg), 1);
  }

  assert.deepEqual(
    [stepUpKrxTicks(1_999, 2, 'stock'), stepDownKrxTicks(2_005, 2, 'stock'), stepUpKrxTicks(49_950, 2, 'stock'), stepDownKrxTicks(50_100, 2, 'stock'), stepUpKrxTicks(49_995, 2, 'etf'), stepDownKrxTicks(50_005, 2, 'etf')],
    [2_005, 1_999, 50_100, 49_950, 50_005, 49_995],
  );

  const serializeCfg = (cfg: ReturnType<typeof resolveFrictionConfig>) => JSON.stringify({
    v: BASE_FRICTION_VERSION, commissionBps: cfg.commissionBps, halfSpreadBps: cfg.halfSpreadBps,
    etfHalfSpreadBps: cfg.etfHalfSpreadBps, impactCoeff: cfg.impactCoeff, advLookback: cfg.advLookback,
    volLookback: cfg.volLookback, applyTickRounding: cfg.applyTickRounding, applySellTax: cfg.applySellTax,
    applyPriceLimits: cfg.applyPriceLimits, costMultiplier: cfg.costMultiplier, maxAdvParticipation: cfg.maxAdvParticipation,
  });
  const emptyPadLen = Buffer.byteLength(serializeCfg(resolveFrictionConfig({ costMultiplier: '' as unknown as number })), 'utf8');
  const boundaryPads = ([55, 56, 0] as const).map((rem) => 'x'.repeat((rem - (emptyPadLen % 64) + 64) % 64));

  for (const partial of [
    undefined,
    { costMultiplier: 1.5, halfSpreadBps: 8 },
    ...boundaryPads.map((s) => ({ costMultiplier: s as unknown as number })),
    { costMultiplier: '한글패딩검증🧪UTF8' as unknown as number },
  ]) {
    const cfg = resolveFrictionConfig(partial);
    const payload = serializeCfg(cfg);
    assert.equal(computeFrictionVersion(cfg), `${BASE_FRICTION_VERSION}:${createHash('sha256').update(payload).digest('hex').slice(0, 12)}`);
  }
  assert.deepEqual(
    boundaryPads.map((s) => Buffer.byteLength(serializeCfg(resolveFrictionConfig({ costMultiplier: s as unknown as number })), 'utf8') % 64),
    [55, 56, 0],
  );
  assert.ok(computeFrictionVersion(DEFAULT_FRICTION_CONFIG).startsWith(`${BASE_FRICTION_VERSION}:`));
});

test('SSOT #2: server/engine.ts와 server/portfolio-engine.ts가 주식 매도 증권거래세 0.20% 차감 및 ETF 면세를 정확히 적용한다', () => {
  assert.equal(KR_STOCK_SELL_TAX_RATE, 0.002);
  const prices = [1_000, 1_000, 1_000, 800, 700, 1_500, 1_600, 1_800, 1_700, 500, 400, 600];
  const dailyBars = prices.map((close, idx) => ({
    date: addDays('20261102', idx), open: close, high: close + 20, low: close - 20, close, volume: 10_000,
  }));

  const stockBt = backtest(prices, { code: '005930', fast: 2, slow: 4, capital: 1_000_000, feeBps: 1.5, slippageBps: 0 });
  const etfBt = backtest(prices, { code: '069500', fast: 2, slow: 4, capital: 1_000_000, feeBps: 1.5, slippageBps: 0 });
  assert.doesNotMatch(stockBt.source, /세금 미포함/);
  assert.doesNotMatch(etfBt.source, /세금 미포함/);
  assert.match(stockBt.source, /0\.20%/);
  assert.match(etfBt.source, /ETF.*면세/);

  for (const tr of stockBt.trades) {
    const amt = tr.qty * tr.price;
    assert.equal(tr.fee, fee(amt, 1.5) + (tr.side === 'sell' ? calcSellTax(amt, false) : 0));
  }
  for (const tr of etfBt.trades) assert.equal(tr.fee, fee(tr.qty * tr.price, 1.5));

  const stockSells = stockBt.trades.filter((t) => t.side === 'sell');
  const etfSells = etfBt.trades.filter((t) => t.side === 'sell');
  assert.ok(stockSells.length > 0 && stockSells[0].fee - etfSells[0].fee === Math.floor(stockSells[0].qty * stockSells[0].price * 0.002));
  assert.ok(stockBt.finalEquity < etfBt.finalEquity);

  const stockDaily = backtestDaily(dailyBars, { code: '005930', fast: 2, slow: 4, capital: 1_000_000, feeBps: 1.5, slippageBps: 0 });
  assert.doesNotMatch(stockDaily.source, /세금 미포함/);
  assert.equal(stockDaily.finalEquity, stockBt.finalEquity);

  const maRule = { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 4 } as const;
  const stockRuleRes = backtestRules(dailyBars, prices, { code: '005930', capital: 1_000_000, feeBps: 1.5, slippageBps: 0, rule: maRule }, 'daily');
  const etfRuleRes = backtestRules(dailyBars, prices, { code: '069500', capital: 1_000_000, feeBps: 1.5, slippageBps: 0, rule: maRule }, 'daily');
  assert.equal(stockRuleRes.finalEquity, stockBt.finalEquity);
  assert.equal(etfRuleRes.finalEquity, etfBt.finalEquity);

  const vbRule = { ...STRATEGY_CATALOG.volatility_breakout.presets.basic, noiseLookback: 5, trendMaPeriod: 5, holdDays: 2 };
  const vbBars = Array.from({ length: 16 }, (_, i) => ({
    date: addDays('20261102', i), open: 10_000 + i * 100, high: 10_300 + i * 100, low: 9_900 + i * 100, close: 10_200 + i * 100,
  }));
  const vbStock = backtestRules(vbBars, vbBars.map((b) => b.open), { code: '005930', capital: 5_000_000, feeBps: 1.5, slippageBps: 0, rule: vbRule }, 'daily');
  assert.doesNotMatch(vbStock.source, /세금 미포함/);
  const vbSell = vbStock.trades.find((t) => t.side === 'sell')!;
  assert.equal(vbSell.fee, fee(vbSell.qty * vbSell.price, 1.5) + calcSellTax(vbSell.qty * vbSell.price, false));

  const dates = Array.from({ length: 45 }, (_, i) => addDays('20260105', i));
  const makeBars = (code: string, fn: (i: number) => number): StoredBar[] =>
    dates.map((date, i) => {
      const close = fn(i);
      return { date, code, open: close, high: close + 50, low: Math.max(1, close - 50), close, volume: 100_000, adjustment: 'raw', source: 'kis-rest', collectedAt: '2026-03-01T00:00:00.000Z' };
    });
  const legs = [
    { code: '005930', bars: makeBars('005930', (i) => (i < 24 ? 50_000 + i * 1_000 : 74_000 - (i - 24) * 1_500)) },
    { code: '069500', bars: makeBars('069500', (i) => (i < 24 ? 30_000 : i < 34 ? 30_000 + (i - 23) * 1_000 : 40_000 - (i - 33) * 2_000)) },
    { code: '148070', bars: makeBars('148070', () => 100_000) },
  ];
  const portRes = backtestPortfolio(legs, {
    runs: legs.map((l, idx) => ({ code: l.code, runId: `00000000-0000-4000-8000-00000000000${idx + 1}` })),
    source: 'kis-rest', from: dates[0], to: dates[dates.length - 1], adjustment: 'raw',
    capital: 10_000_000, feeBps: 1.5, slippageBps: 0,
    rule: { kind: 'dual_momentum', assets: ['005930', '069500'], safeAsset: '148070', lookbackDays: 20, rebalanceDays: 5 },
  });
  assert.doesNotMatch(portRes.source, /세금 미포함/);
  assert.match(portRes.source, /0\.20%.*ETF 면세/);
  const portStockSell = portRes.trades.find((t) => t.code === '005930' && t.side === 'sell')!;
  const portEtfSell = portRes.trades.find((t) => t.code === '069500' && t.side === 'sell')!;
  assert.equal(portStockSell.fee, fee(portStockSell.qty * portStockSell.price, 1.5) + calcSellTax(portStockSell.qty * portStockSell.price, false));
  assert.equal(portEtfSell.fee, fee(portEtfSell.qty * portEtfSell.price, 1.5));
});

test('SSOT #3: shared/indicators.ts의 모든 지표 함수가 shared/quant/indicators.ts 단일 구현을 그대로 re-export하며 경계값이 일치한다', () => {
  for (const name of ['sma', 'ema', 'wilder', 'rollingHighest', 'rollingLowest', 'averageVolume', 'atr', 'rsi', 'bollinger', 'macd', 'dmi'] as const) {
    assert.equal(legacyIndicators[name], (quantIndicators as Record<string, unknown>)[name]);
    assert.equal(legacyIndicators[name], (quantIndex as Record<string, unknown>)[name]);
  }
  assert.equal(legacyIndicators.averageVolume, legacyIndicators.sma);
  assert.ok(Number.isNaN(legacyIndicators.sma([10, 20], 3)));
  assert.ok(Number.isNaN(legacyIndicators.sma([], 1)));
  assert.ok(Number.isNaN(legacyIndicators.ema([10, 20], 3)));
  assert.ok(Number.isNaN(legacyIndicators.wilder([10, 20], 3)));
  assert.ok(Number.isNaN(legacyIndicators.rollingHighest([10, 20], 3)));
  assert.ok(Number.isNaN(legacyIndicators.rollingLowest([10, 20], 3)));
  assert.ok(Number.isNaN(legacyIndicators.atr([{ high: 12, low: 10, close: 11 }], 2)));
  assert.ok(Number.isNaN(legacyIndicators.rsi([10, 11], 2)));
  assert.ok(Number.isNaN(legacyIndicators.bollinger([10, 20], 3, 2).mid));
  assert.ok(Number.isNaN(legacyIndicators.macd([10, 20, 30], 12, 26, 9).hist));
  const shortDmi = legacyIndicators.dmi([{ high: 12, low: 10, close: 11 }], 3);
  assert.deepEqual({ plusDI: shortDmi.plusDI, minusDI: shortDmi.minusDI, prevPlus: shortDmi.prev.plusDI, prevMinus: shortDmi.prev.minusDI }, { plusDI: 0, minusDI: 0, prevPlus: 0, prevMinus: 0 });
  assert.ok(Number.isNaN(shortDmi.adx) && Number.isNaN(shortDmi.prev.adx));
  const large = Array.from({ length: 200_000 }, (_, i) => i + 1);
  assert.equal(legacyIndicators.rollingHighest(large, 200_000), 200_000);
  assert.equal(legacyIndicators.rollingLowest(large, 200_000), 1);

  // 1R Major 1 회귀: rsiSeries · rsi에 NaN / ±Infinity / 오버플로 포함 시 유한값(0·50·100)으로 치환되지 않고 NaN(Fail-Closed)을 전파한다
  for (const poisonedSeed of [
    [Number.NaN, 100, 99, 98],
    [100, Number.NaN, 99, 98],
    [100, Number.POSITIVE_INFINITY, 99, 98],
    [100, Number.NEGATIVE_INFINITY, 101, 102],
    [-1e308, 1e308, 100, 90],
  ]) {
    const s = quantIndicators.rsiSeries(poisonedSeed, 2);
    assert.ok(s.every((v) => Number.isNaN(v)), `시드 구간 비유한 입력은 전 구간 NaN이어야 함: ${JSON.stringify(s)}`);
    assert.ok(Number.isNaN(legacyIndicators.rsi(poisonedSeed, 2)));
  }

  for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const postSeed = [100, 102, 101, badVal, 95, 90];
    const s = quantIndicators.rsiSeries(postSeed, 2);
    assert.ok(Number.isFinite(s[2]), '오염 이전 확정 시점(idx=2)의 RSI는 유한값이어야 함');
    assert.ok(Number.isNaN(s[3]) && Number.isNaN(s[4]) && Number.isNaN(s[5]), '오염 시점 이후 Wilder 평활이 유한값으로 복구되면 안 됨');
    assert.ok(Number.isNaN(legacyIndicators.rsi(postSeed, 2)));
  }
});
