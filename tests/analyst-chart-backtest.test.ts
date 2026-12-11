import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  ANALYST_CHART_SCHEMA_VERSION,
  KRX_CHART_COLORS,
  analystChartModelSchema,
  buildDemoBacktestAnalystChart,
  buildDemoBacktestAnalystChartWithMeta,
  buildPortfolioBacktestAnalystChart,
  buildPortfolioBacktestAnalystChartWithMeta,
  buildSingleBacktestAnalystChart,
  buildSingleBacktestAnalystChartWithMeta,
  isPortfolioExperiment,
  multiAssetAllocationAnalystChartModelSchema,
  singleSymbolAnalystChartModelSchema,
} from '../shared/analyst-chart/index.ts';
import { singleExperimentSchema, type SingleExperiment } from '../shared/backtest.ts';
import type { DailyRun, StoredBar } from '../shared/market-data.ts';
import { PORTFOLIO_CATALOG } from '../shared/portfolio-rules.ts';
import { STRATEGY_CATALOG } from '../shared/strategy-rules.ts';
import { createExperiment } from '../server/backtest.ts';
import { backtest, backtestRules } from '../server/engine.ts';
import { Store } from '../server/store.ts';
import { emptyStatus } from '../shared/status.ts';
import { dailyFixture } from './backtest-fixture.ts';

function generateDailyBars(
  code: string,
  count: number,
  options?: {
    startPrice?: number;
    slope?: number;
    waveAmp?: number;
    phaseShift?: number;
    adjustment?: 'raw' | 'adjusted';
  },
): { run: DailyRun; bars: StoredBar[] } {
  const startPrice = options?.startPrice ?? 50_000;
  const slope = options?.slope ?? 40;
  const waveAmp = options?.waveAmp ?? 0.03;
  const phaseShift = options?.phaseShift ?? 0;
  const adjustment = options?.adjustment ?? 'raw';

  const bars: StoredBar[] = [];
  const dates: string[] = [];
  let cursor = new Date('2022-01-03T00:00:00Z');
  let prevClose = startPrice;

  while (bars.length < count) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) {
      const idx = bars.length;
      const ymd = cursor.toISOString().slice(0, 10).replaceAll('-', '');
      const wave =
        Math.sin(idx * 0.16 + phaseShift) * (startPrice * waveAmp) +
        Math.cos(idx * 0.055 + phaseShift) * (startPrice * waveAmp * 0.8);
      const close = Math.max(1_500, Math.round(startPrice + idx * slope + wave));
      const open = Math.max(1_500, Math.round((prevClose + close) / 2));
      const spread = Math.max(80, Math.round(close * 0.002));
      const high = Math.max(open, close) + spread;
      const low = Math.max(500, Math.min(open, close) - spread);
      const volume =
        close > prevClose
          ? 2_200_000 + ((idx * 173_000) % 900_000)
          : 900_000 + ((idx * 97_000) % 400_000);
      dates.push(ymd);
      bars.push({
        code,
        date: ymd,
        open,
        high,
        low,
        close,
        volume,
        adjustment,
        source: 'kis-rest',
        collectedAt: '2026-12-09T09:00:00.000Z',
      });
      prevClose = close;
    }
    cursor = new Date(cursor.getTime() + 86_400_000);
  }

  const lastDate = dates.at(-1)!;
  const captureDateObj = new Date(
    Date.UTC(
      Number(lastDate.slice(0, 4)),
      Number(lastDate.slice(4, 6)) - 1,
      Number(lastDate.slice(6, 8)) + 5,
    ),
  );
  const captureDate = captureDateObj.toISOString().slice(0, 10).replaceAll('-', '');
  const idSuffix = code.padStart(12, '0').slice(0, 12);
  const run: DailyRun = {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${idSuffix}`,
    code,
    from: dates[0]!,
    to: lastDate,
    adjustment,
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
    startedAt: '2026-12-09T09:00:00.000Z',
    captureDate,
    coverageComplete: true,
    nextDate: null,
    calendar: { source: 'https://example.test/krx', dates },
    status: {
      ...emptyStatus('kis-paper'),
      phase: 'ready',
      complete: true,
      observedAt: '2026-12-09T09:00:00.000Z',
      lastSuccessAt: '2026-12-09T09:00:00.000Z',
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
  return { run, bars };
}

test('v1(daily-ma-next-open-v1) 저장 일봉 백테스트 및 date 누락 구형 레코드 폴백을 검증한다', () => {
  const store = new Store(':memory:');
  const f = dailyFixture();
  try {
    store.saveDaily(f.run, f.bars);
    const exp = createExperiment(store, f.input) as SingleExperiment;
    assert.equal(exp.snapshot.engineVersion, 'daily-ma-next-open-v1');

    const bundle = buildSingleBacktestAnalystChartWithMeta({
      experiment: exp,
      symbolName: '한화 우선주 테스트',
    });
    const model = buildSingleBacktestAnalystChart({
      experiment: exp,
      symbolName: '한화 우선주 테스트',
    });
    assert.deepEqual(bundle.model, model);
    singleSymbolAnalystChartModelSchema.parse(model);
    assert.equal(model.schemaVersion, ANALYST_CHART_SCHEMA_VERSION);
    assert.equal(model.sourceMode, 'backtest_experiment');
    assert.equal(model.candles.length, f.bars.length);
    assert.equal(model.markers.length, exp.result.trades.length);
    assert.ok(model.zones.some(z => z.tone === 'holding_profit' || z.tone === 'holding_loss'));

    // 모든 거래 행이 유효한 단계 번호와 날짜로 매핑되어야 함
    for (let i = 0; i < exp.result.trades.length; i++) {
      assert.ok(bundle.tradeIndexToStep[i]! >= 1);
      assert.match(bundle.tradeTimes[i]!, /^\d{4}-\d{2}-\d{2}$/);
    }

    // 구형 date/signalDate 누락 레코드에서도 bar 인덱스 기반 날짜 폴백으로 정상 동작
    const legacyMissingDateExp = singleExperimentSchema.parse({
      ...exp,
      result: {
        ...exp.result,
        trades: exp.result.trades.map(t => ({ ...t, date: undefined, signalDate: undefined })),
      },
    });
    const fallbackBundle = buildSingleBacktestAnalystChartWithMeta({
      experiment: legacyMissingDateExp,
    });
    singleSymbolAnalystChartModelSchema.parse(fallbackBundle.model);
    assert.deepEqual(fallbackBundle.tradeTimes, bundle.tradeTimes);
  } finally {
    store.close();
  }
});

test('v2(daily-rules-next-open-v2) 다중 규칙·샹들리에 오버레이·미청산 마감·0건 거래를 검증한다', () => {
  const store = new Store(':memory:');
  const { run, bars } = generateDailyBars('005930', 180, {
    startPrice: 65_000,
    slope: 75,
    waveAmp: 0.055,
  });
  try {
    store.saveDaily(run, bars);

    // 1) 돈키안 돌파 + 샹들리에 추적손절
    const exp = createExperiment(store, {
      runId: run.id,
      source: 'kis-rest',
      code: '005930',
      from: run.from,
      to: run.to,
      adjustment: 'raw',
      capital: 10_000_000,
      feeBps: 5,
      slippageBps: 5,
      rule: STRATEGY_CATALOG.donchian_breakout.presets.aggressive,
      overlay: { chandelier: { atrPeriod: 14, atrMultiplier: 2.5 } },
    }) as SingleExperiment;
    assert.equal(exp.snapshot.engineVersion, 'daily-rules-next-open-v2');
    assert.ok(exp.result.trades.length >= 2);

    const bundle = buildSingleBacktestAnalystChartWithMeta({
      experiment: exp,
      symbolName: '삼성전자',
    });
    const parsed = singleSymbolAnalystChartModelSchema.parse(bundle.model);
    assert.equal(parsed.candles.length, bars.length);
    assert.equal(parsed.markers.length, exp.result.trades.length);
    assert.equal(parsed.markers.find(m => m.side === 'buy')?.color, KRX_CHART_COLORS.up);
    assert.equal(parsed.markers.find(m => m.side === 'sell')?.color, KRX_CHART_COLORS.down);
    assert.ok(parsed.lineSeries.some(s => s.id.startsWith('bt-chandelier-')));
    assert.ok(parsed.lineSeries.some(s => s.pane === 'volume'));
    assert.ok(parsed.priceLines.some(l => l.role === 'chandelier_stop'));
    assert.ok(bundle.roundTrips.length >= 1);
    assert.ok(
      bundle.model.briefingSteps.some(
        s => s.summary.includes('매수') && s.summary.includes('수수료'),
      ),
    );

    // 2) 미청산 보유 마감(isOpen=true) 테스트: 마지막 구간을 지속 상승시켜 보유 상태로 종료
    const openBars = bars.map((b, idx) => {
      if (idx < 140) return b;
      const rally = 75_000 + (idx - 140) * 800;
      return {
        ...b,
        open: rally - 150,
        high: rally + 400,
        low: rally - 200,
        close: rally,
        volume: 2_800_000,
      };
    });
    const openRun: DailyRun = {
      ...run,
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-000000005930',
    };
    store.saveDaily(openRun, openBars);
    const openExp = createExperiment(store, {
      runId: openRun.id,
      source: 'kis-rest',
      code: '005930',
      from: openRun.from,
      to: openRun.to,
      adjustment: 'raw',
      capital: 10_000_000,
      feeBps: 5,
      slippageBps: 5,
      rule: STRATEGY_CATALOG.ma_crossover.presets.basic,
    }) as SingleExperiment;
    const openBundle = buildSingleBacktestAnalystChartWithMeta({
      experiment: openExp,
      symbolName: '삼성전자',
    });
    singleSymbolAnalystChartModelSchema.parse(openBundle.model);
    assert.equal(openBundle.roundTrips.at(-1)?.isOpen, true, '마지막 구간 상승 시 미청산 보유 마감 상태여야 함');
    assert.ok(openBundle.model.priceLines.some(l => l.role === 'avg_cost'));

    // 3) 거래 0건인 까다로운 조건에서도 크래시 없이 관망 브리핑 생성
    const zeroExp = createExperiment(store, {
      runId: run.id,
      source: 'kis-rest',
      code: '005930',
      from: run.from,
      to: run.to,
      adjustment: 'raw',
      capital: 10_000_000,
      feeBps: 5,
      slippageBps: 5,
      rule: {
        kind: 'donchian_breakout',
        entryLookback: 80,
        exitLookback: 40,
        volumeMultiplier: 4.9,
      },
    }) as SingleExperiment;
    assert.equal(zeroExp.result.trades.length, 0);
    const zeroBundle = buildSingleBacktestAnalystChartWithMeta({
      experiment: zeroExp,
      symbolName: '삼성전자',
    });
    singleSymbolAnalystChartModelSchema.parse(zeroBundle.model);
    assert.equal(zeroBundle.model.markers.length, 0);
    assert.equal(zeroBundle.roundTrips.length, 0);
    assert.ok(zeroBundle.model.briefingSteps[0]!.summary.includes('0건'));
  } finally {
    store.close();
  }
});

test('v3(daily-portfolio-next-open-v3) 다종목 백테스트가 저장된 rebalances 비중과 100% 일치하고 리밸런싱·거래 연동을 제공한다', () => {
  const store = new Store(':memory:');
  const assetA = generateDailyBars('069500', 140, {
    startPrice: 35_000,
    slope: 45,
    waveAmp: 0.06,
    phaseShift: 0,
  });
  const assetB = generateDailyBars('005930', 140, {
    startPrice: 70_000,
    slope: -15,
    waveAmp: 0.055,
    phaseShift: 2.1,
  });
  const safeAsset = generateDailyBars('148070', 140, {
    startPrice: 100_000,
    slope: 12,
    waveAmp: 0.005,
    phaseShift: 0.5,
  });

  try {
    store.saveDaily(assetA.run, assetA.bars);
    store.saveDaily(assetB.run, assetB.bars);
    store.saveDaily(safeAsset.run, safeAsset.bars);

    // 1) 안전자산 포함 듀얼 모멘텀
    const exp = createExperiment(store, {
      runs: [
        { code: '069500', runId: assetA.run.id },
        { code: '005930', runId: assetB.run.id },
        { code: '148070', runId: safeAsset.run.id },
      ],
      source: 'kis-rest',
      from: assetA.run.from,
      to: assetA.run.to,
      adjustment: 'raw',
      capital: 10_000_000,
      feeBps: 5,
      slippageBps: 5,
      rule: {
        kind: 'dual_momentum',
        assets: ['069500', '005930'],
        safeAsset: '148070',
        ...PORTFOLIO_CATALOG.dual_momentum.presets.aggressive,
      },
    });
    if (!isPortfolioExperiment(exp)) {
      throw new Error('v3 실험이 아닙니다.');
    }

    const bundle = buildPortfolioBacktestAnalystChartWithMeta({
      experiment: exp,
      assetNames: {
        '069500': 'KODEX 200',
        '005930': '삼성전자',
        '148070': 'KOSEF 국고채10년',
      },
    });
    const direct = buildPortfolioBacktestAnalystChart({
      experiment: exp,
      assetNames: {
        '069500': 'KODEX 200',
        '005930': '삼성전자',
        '148070': 'KOSEF 국고채10년',
      },
    });
    assert.deepEqual(bundle.model, direct);
    multiAssetAllocationAnalystChartModelSchema.parse(bundle.model);

    // weightSteps는 저장된 rebalances와 수식 오차 0건으로 1:1 일치해야 함
    const rebalances = exp.result.rebalances;
    assert.equal(bundle.model.weightSteps.length, rebalances.length);
    for (let i = 0; i < rebalances.length; i++) {
      const savedReb = rebalances[i]!;
      const step = bundle.model.weightSteps[i]!;
      assert.equal(step.date.replaceAll('-', ''), savedReb.date);
      assert.equal(step.signalDate?.replaceAll('-', ''), savedReb.signalDate);
      assert.equal(step.reason, savedReb.reason);
      for (const t of savedReb.targets) {
        const matched = step.weights.find(w => w.code === t.code);
        assert.ok(matched, `weightStep[${i}]에 ${t.code} 존재해야 함`);
        assert.equal(matched.weight, t.weight);
      }
      assert.ok(bundle.rebalanceIndexToStep[i]! >= 1);
    }

    for (let tIdx = 0; tIdx < exp.result.trades.length; tIdx++) {
      assert.ok(bundle.tradeIndexToRebalanceIndex[tIdx] !== undefined);
    }

    // 2) safeAsset 없는 faber_gtaa → 잔여 비중 CASH('현금 대피') 생성 검증
    const cashExp = createExperiment(store, {
      runs: [
        { code: '069500', runId: assetA.run.id },
        { code: '005930', runId: assetB.run.id },
      ],
      source: 'kis-rest',
      from: assetA.run.from,
      to: assetA.run.to,
      adjustment: 'raw',
      capital: 10_000_000,
      feeBps: 5,
      slippageBps: 5,
      rule: {
        kind: 'faber_gtaa',
        assets: ['069500', '005930'],
        safeAsset: null,
        ...PORTFOLIO_CATALOG.faber_gtaa.presets.aggressive,
      },
    });
    if (!isPortfolioExperiment(cashExp)) {
      throw new Error('v3 실험이 아닙니다.');
    }
    const cashBundle = buildPortfolioBacktestAnalystChartWithMeta({ experiment: cashExp });
    multiAssetAllocationAnalystChartModelSchema.parse(cashBundle.model);
    assert.ok(
      cashBundle.model.weightSteps.some(ws => ws.weights.some(w => w.code === 'CASH')),
      '안전자산 미지정 시 현금 대피(CASH) 비중이 포함되어야 함',
    );
  } finally {
    store.close();
  }
});

test('DEMO 합성 백테스트 빌더가 종가 단일 시계열(v1 SMA · v2 규칙 · 0건)을 유효 캔들과 합성 배지로 변환한다', () => {
  const prices = Array.from({ length: 90 }, (_, idx) => {
    const wave = Math.sin(idx * 0.25) * 4_500;
    return Math.max(10_000, Math.round(50_000 + idx * 120 + wave));
  });

  // 1) v1 SMA DEMO
  const v1Res = backtest(prices, { code: '069500', fast: 5, slow: 20, capital: 10_000_000, feeBps: 1.5, slippageBps: 0 });
  const v1Bundle = buildDemoBacktestAnalystChartWithMeta({
    code: '069500',
    name: 'KODEX 200',
    prices,
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
    capital: 10_000_000,
    feeBps: 1.5,
    slippageBps: 0,
    result: v1Res,
  });
  const v1Model = buildDemoBacktestAnalystChart({
    code: '069500',
    name: 'KODEX 200',
    prices,
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
    capital: 10_000_000,
    feeBps: 1.5,
    slippageBps: 0,
    result: v1Res,
  });
  assert.deepEqual(v1Bundle.model, v1Model);
  singleSymbolAnalystChartModelSchema.parse(v1Model);
  assert.equal(v1Model.candles.length, prices.length);
  assert.ok(v1Model.candles.every(c => c.open === c.close && c.high === c.close && c.low === c.close && c.volume === 0));
  assert.ok(v1Model.positionDiagnosis.strategyTags.some(t => t.includes('DEMO 합성')));

  // 2) v2 종가 규칙(RSI 눌림목) DEMO
  const rsiRule = STRATEGY_CATALOG.rsi2_pullback.presets.aggressive;
  const v2Res = backtestRules(
    prices.map(close => ({ close })),
    prices,
    { capital: 10_000_000, feeBps: 1.5, slippageBps: 0, rule: rsiRule },
    'demo',
  );
  const v2Bundle = buildDemoBacktestAnalystChartWithMeta({
    code: '069500',
    name: 'KODEX 200',
    prices,
    rule: rsiRule,
    capital: 10_000_000,
    feeBps: 1.5,
    slippageBps: 0,
    result: v2Res,
  });
  singleSymbolAnalystChartModelSchema.parse(v2Bundle.model);
  assert.equal(v2Bundle.model.markers.length, v2Res.trades.length);
});

test('1,000봉 대용량 단일(v2) 및 다종목(v3) 백테스트 차트 생성이 1초 이내·결정론적으로 동작하며 계약 v1을 통과한다', () => {
  const store = new Store(':memory:');
  const barCount = 1_000;
  const stockA = generateDailyBars('005930', barCount, { startPrice: 60_000, slope: 25, waveAmp: 0.08 });
  const stockB = generateDailyBars('069500', barCount, { startPrice: 32_000, slope: 18, waveAmp: 0.07, phaseShift: 1.6 });
  const bond = generateDailyBars('148070', barCount, { startPrice: 100_000, slope: 8, waveAmp: 0.005 });

  try {
    store.saveDaily(stockA.run, stockA.bars);
    store.saveDaily(stockB.run, stockB.bars);
    store.saveDaily(bond.run, bond.bars);

    const singleExp = createExperiment(store, {
      runId: stockA.run.id,
      source: 'kis-rest',
      code: '005930',
      from: stockA.run.from,
      to: stockA.run.to,
      adjustment: 'raw',
      capital: 10_000_000,
      feeBps: 5,
      slippageBps: 5,
      rule: STRATEGY_CATALOG.ma_crossover.presets.aggressive,
      overlay: { chandelier: { atrPeriod: 14, atrMultiplier: 2.5 } },
    }) as SingleExperiment;

    const t0 = performance.now();
    const sBundle1 = buildSingleBacktestAnalystChartWithMeta({ experiment: singleExp, symbolName: '삼성전자' });
    const singleElapsedMs = performance.now() - t0;
    const sBundle2 = buildSingleBacktestAnalystChartWithMeta({ experiment: singleExp, symbolName: '삼성전자' });

    assert.equal(sBundle1.model.candles.length, barCount);
    assert.ok(singleElapsedMs < 1_000, `단일 1,000봉 생성 시간(${singleElapsedMs.toFixed(1)}ms) < 1,000ms`);
    assert.deepEqual(JSON.parse(JSON.stringify(sBundle1)), JSON.parse(JSON.stringify(sBundle2)));
    analystChartModelSchema.parse(sBundle1.model);
    assert.ok(sBundle1.model.callouts.length <= 6);
    assert.ok(sBundle1.model.briefingSteps.length <= 6);
    for (let i = 0; i < singleExp.result.trades.length; i++) {
      assert.ok(sBundle1.tradeIndexToStep[i]! >= 1, `trade[${i}]가 단계에 매핑되어야 함`);
    }

    const pfExp = createExperiment(store, {
      runs: [
        { code: '005930', runId: stockA.run.id },
        { code: '069500', runId: stockB.run.id },
        { code: '148070', runId: bond.run.id },
      ],
      source: 'kis-rest',
      from: stockA.run.from,
      to: stockA.run.to,
      adjustment: 'raw',
      capital: 10_000_000,
      feeBps: 5,
      slippageBps: 5,
      rule: {
        kind: 'dual_momentum',
        assets: ['005930', '069500'],
        safeAsset: '148070',
        ...PORTFOLIO_CATALOG.dual_momentum.presets.basic,
      },
    });
    if (!isPortfolioExperiment(pfExp)) {
      throw new Error('v3 실험이 아닙니다.');
    }

    const t1 = performance.now();
    const pBundle1 = buildPortfolioBacktestAnalystChartWithMeta({ experiment: pfExp });
    const pfElapsedMs = performance.now() - t1;
    const pBundle2 = buildPortfolioBacktestAnalystChartWithMeta({ experiment: pfExp });

    assert.equal(pBundle1.model.dates.length, barCount);
    assert.ok(pfElapsedMs < 1_000, `다종목 1,000봉 생성 시간(${pfElapsedMs.toFixed(1)}ms) < 1,000ms`);
    assert.deepEqual(JSON.parse(JSON.stringify(pBundle1)), JSON.parse(JSON.stringify(pBundle2)));
    analystChartModelSchema.parse(pBundle1.model);
    assert.equal(pBundle1.model.weightSteps.length, pfExp.result.rebalances.length);
    for (let i = 0; i < pfExp.result.rebalances.length; i++) {
      assert.ok(pBundle1.rebalanceIndexToStep[i]! >= 1);
    }
  } finally {
    store.close();
  }
});

test('DEMO 종가 배열에 무효 값이 섞여도 trade.bar 인덱스가 밀리지 않고 정확히 매핑된다', () => {
  const prices = [0, Number.NaN, 10_000, 10_200, 10_500, 10_800, 11_100, 11_400];
  const bundle = buildDemoBacktestAnalystChartWithMeta({
    code: '069500',
    name: 'KODEX 200',
    prices,
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 4 },
    capital: 10_000_000,
    feeBps: 0,
    slippageBps: 0,
    result: {
      equity: [10_000_000, 10_000_000, 10_000_000, 10_000_000, 10_294_117, 10_588_235, 10_882_352, 11_176_470],
      trades: [
        // 원래 prices[3] = 10_200 (유효 인덱스 1) -> 필터링 후 2가 아니라 1에 매핑되어야 함
        { bar: 3, side: 'buy', price: 10_200, qty: 100, fee: 0, reason: '단기 돌파' },
        // 범위 초과 bar는 마지막 유효 봉(인덱스 5)으로 안전 보정되어야 함
        { bar: 99, side: 'sell', price: 11_400, qty: 100, fee: 0, reason: '종료 청산' },
      ],
      finalEquity: 11_176_470,
      returnPct: 11.76,
      maxDrawdown: 0,
      fees: 0,
      slippageCost: 0,
      source: 'demo-synthetic',
    },
  });

  singleSymbolAnalystChartModelSchema.parse(bundle.model);
  assert.equal(bundle.model.candles.length, 6);
  assert.equal(bundle.model.markers[0]?.time, bundle.model.candles[1]?.time);
  assert.equal(bundle.model.markers[1]?.time, bundle.model.candles[5]?.time);
});

test('손익 0원(보합) 라운드트리프는 차트 톤·음영·라벨·승률에서 일관되게 보합으로 판정된다', () => {
  const prices = [10_000, 10_000, 10_000, 10_000, 10_000, 10_000];
  const bundle = buildDemoBacktestAnalystChartWithMeta({
    code: '069500',
    name: 'KODEX 200',
    prices,
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 2, slow: 4 },
    capital: 10_000_000,
    feeBps: 0,
    slippageBps: 0,
    result: {
      equity: prices.map(() => 10_000_000),
      trades: [
        { bar: 1, side: 'buy', price: 10_000, qty: 100, fee: 0, reason: '동일가 진입' },
        { bar: 4, side: 'sell', price: 10_000, qty: 100, fee: 0, reason: '동일가 청산' },
      ],
      finalEquity: 10_000_000,
      returnPct: 0,
      maxDrawdown: 0,
      fees: 0,
      slippageCost: 0,
      source: 'demo-synthetic',
    },
  });

  singleSymbolAnalystChartModelSchema.parse(bundle.model);
  assert.equal(bundle.model.callouts[0]?.tone, 'watch');
  assert.equal(bundle.model.briefingSteps[0]?.tone, 'watch');
  assert.equal(bundle.model.zones[0]?.tone, 'caution');
  assert.match(bundle.model.zones[0]?.label ?? '', /보합 0\.00%/);
  assert.match(bundle.model.positionDiagnosis.headline, /승률 0% \(0\/1\)/);
  const winMetric = bundle.diagnosisMetrics.find(m => m.label === '라운드트리프 승률');
  assert.ok(winMetric, '라운드트리프 승률 지표가 존재해야 함');
  assert.equal(winMetric.value, '0% (0/1)');
});
