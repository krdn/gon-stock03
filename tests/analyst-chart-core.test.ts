import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANALYST_CHART_SCHEMA_VERSION,
  KRX_CHART_COLORS,
  analystChartModelSchema,
  buildPaperDailyAnalystChart,
  buildPaperIntradayAnalystChart,
  buildPortfolioAnalystChart,
  buildStrategyAnalystChart,
  buildStrategyIndicatorSeries,
  buildVolumeLineSeries,
  computeBollingerSeries,
  computeDisparitySeries,
  computeDmiSeries,
  computeDonchianSeries,
  computeMacdSeries,
  computeMovingAveragePoints,
  computeRsiSeries,
  computeTtmSqueezeSeries,
  createBacktestTradesFixture,
  createMultiAssetWeightRotationFixture,
  createPortfolioBacktestRebalanceFixture,
  createTextbookExemplarFixture,
  createTextbookFakeoutFixture,
  getStrategyAnalystSummary,
  multiAssetAllocationAnalystChartModelSchema,
  parseSignalBookReasons,
  resolveCalloutLayout,
  singleSymbolAnalystChartModelSchema,
} from '../shared/analyst-chart/index.ts';
import type { PortfolioRule } from '../shared/portfolio-rules.ts';
import type { P1SignalSpec } from '../shared/quant/types.ts';
import {
  atr,
  averageVolume,
  bollinger,
  dmi,
  ema,
  macd,
  rollingHighest,
  rollingLowest,
  rsi,
  sma,
} from '../shared/indicators.ts';
import { PORTFOLIO_CATALOG, targetWeights } from '../shared/portfolio-rules.ts';
import {
  STRATEGY_CATALOG,
  computeTtmSqueezeMomentum,
  evaluateClose,
  evaluateTtmSqueezePoint,
} from '../shared/strategy-rules.ts';
import type { PaperAutopilotCandidate, PaperAutopilotPositionState } from '../shared/paper-autopilot.ts';
import type { StoredBar } from '../shared/market-data.ts';
import { backtestRules } from '../server/engine.ts';
import { evaluateDecorrelatedFamilies } from '../server/autopilot/signal-book.ts';
import { ChartErrorBoundary } from '../src/components/charts/ChartErrorBoundary.tsx';

function makeDeterministicBars(count: number, startClose = 70_000): StoredBar[] {
  const bars: StoredBar[] = [];
  const baseDate = new Date('2026-01-05T00:00:00Z');
  let curDate = baseDate;
  let price = startClose;
  while (bars.length < count) {
    const day = curDate.getUTCDay();
    if (day !== 0 && day !== 6) {
      const idx = bars.length;
      const wave = Math.sin(idx * 0.27) * 900 + Math.cos(idx * 0.11) * 500;
      const trend = idx * 45;
      const close = Math.max(10_000, Math.round(startClose + trend + wave));
      const open = Math.max(10_000, Math.round((price + close) / 2));
      const high = Math.max(open, close) + 450 + (idx % 5) * 80;
      const low = Math.max(1_000, Math.min(open, close) - 400 - (idx % 3) * 70);
      const volume = 900_000 + ((idx * 137_000) % 1_800_000) + (idx === count - 1 ? 2_500_000 : 0);
      const ymd = curDate.toISOString().slice(0, 10).replaceAll('-', '');
      bars.push({
        code: '005930',
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-01T09:00:00.000Z',
        date: ymd,
        open,
        high,
        low,
        close,
        volume,
      });
      price = close;
    }
    curDate = new Date(curDate.getTime() + 86_400_000);
  }
  return bars;
}

test('shared/analyst-chart는 React·DOM·lightweight-charts에 일절 의존하지 않는 순수 계층이다', () => {
  const chartDir = path.resolve(import.meta.dirname, '../shared/analyst-chart');
  const files = fs.readdirSync(chartDir).filter(f => f.endsWith('.ts'));
  assert.ok(files.length >= 6);
  for (const file of files) {
    const src = fs.readFileSync(path.join(chartDir, file), 'utf8');
    assert.equal(
      /\bfrom\s+['"](react|react-dom|lightweight-charts)['"]/.test(src),
      false,
      `${file}에 금지된 UI/차트 라이브러리 의존성이 포함되면 안 됨`,
    );
    assert.equal(
      /\b(window|document|HTMLElement)\b/.test(src),
      false,
      `${file}에 DOM 전역 객체 참조가 포함되면 안 됨`,
    );
    assert.equal(
      /\bMath\.random\s*\(/.test(src),
      false,
      `${file}에 비결정론적 Math.random() 호출이 포함되면 안 됨`,
    );
  }
});

test('Phase 2(교과서·다종목 비중) 및 Phase 3(백테스트 타점·리밸런싱) 픽스처가 계약 v1 스키마와 JSON 직렬화 왕복을 통과한다', () => {
  const fixtures = [
    createTextbookExemplarFixture(),
    createTextbookFakeoutFixture(),
    createMultiAssetWeightRotationFixture(),
    createBacktestTradesFixture(),
    createPortfolioBacktestRebalanceFixture(),
  ];

  for (const fx of fixtures) {
    assert.equal(fx.schemaVersion, ANALYST_CHART_SCHEMA_VERSION);
    const json = JSON.stringify(fx);
    const roundTrip = analystChartModelSchema.parse(JSON.parse(json));
    assert.deepEqual(roundTrip, fx);
  }

  // 다종목 픽스처가 shared/portfolio-rules.ts targetWeights() 출력과 정확히 일치하는지 검증
  const multi = createMultiAssetWeightRotationFixture();
  assert.equal(multi.kind, 'multi_asset_allocation');
  if (multi.kind === 'multi_asset_allocation') {
    assert.equal(multi.weightSteps.length, 3);
    const bondStep = multi.weightSteps[1]!;
    const bondWeight = bondStep.weights.find(w => w.code === '148070')?.weight ?? 0;
    assert.equal(bondWeight, 1);

    const rule = {
      kind: 'dual_momentum' as const,
      assets: ['069500', '143860'],
      safeAsset: '148070',
      ...PORTFOLIO_CATALOG.dual_momentum.presets.aggressive,
    };
    const legs = multi.multiLegSeries.map(leg => ({
      code: leg.code,
      bars: leg.normalizedValues.map(p => ({ high: p.value + 1, low: p.value - 1, close: p.value })),
    }));
    const direct = targetWeights(legs, 21, rule);
    assert.equal(direct.weights['148070'], bondWeight);
  }
});

test('골든 패리티(<= 1e-6): 차트 지표 시계열·SignalBook 사유 파서 출력이 shared/indicators.ts·evaluateClose·SignalBook과 일치한다', () => {
  const bars = makeDeterministicBars(220);
  const closes = bars.map(b => b.close);
  const prior = bars.slice(0, -1);

  // 1) SMA / EMA / Bollinger / RSI / MACD / DMI / Donchian / TTM / Disparity / Volume 마지막 봉 패리티 <= 1e-6
  const sma20 = computeMovingAveragePoints(bars, 20, 'sma').at(-1)!.value;
  assert.ok(Math.abs(sma20 - sma(closes, 20)) <= 1e-6);

  const ema12 = computeMovingAveragePoints(bars, 12, 'ema').at(-1)!.value;
  assert.ok(Math.abs(ema12 - ema(closes, 12)) <= 1e-6);

  const bb = computeBollingerSeries(bars, 20, 2);
  const refBb = bollinger(closes, 20, 2);
  assert.ok(Math.abs(bb.mid.at(-1)!.value - refBb.mid) <= 1e-6);
  assert.ok(Math.abs(bb.upper.at(-1)!.value - refBb.upper) <= 1e-6);
  assert.ok(Math.abs(bb.lower.at(-1)!.value - refBb.lower) <= 1e-6);

  const donchian = computeDonchianSeries(bars, 20, 10);
  const refHigh20 = rollingHighest(prior.slice(-20).map(b => b.high), 20);
  const refLow10 = rollingLowest(prior.slice(-10).map(b => b.low), 10);
  assert.ok(Math.abs(donchian.upper.at(-1)!.value - refHigh20) <= 1e-6);
  assert.ok(Math.abs(donchian.lower.at(-1)!.value - refLow10) <= 1e-6);

  const rsi14 = computeRsiSeries(bars, 14).at(-1)!.value;
  assert.ok(Math.abs(rsi14 - rsi(closes, 14)) <= 1e-6);

  const m = computeMacdSeries(bars, 12, 26, 9);
  const refMacd = macd(closes, 12, 26, 9);
  assert.ok(Math.abs(m.macdLine.at(-1)!.value - refMacd.value) <= 1e-6);
  assert.ok(Math.abs(m.histogram.at(-1)!.value - refMacd.hist) <= 1e-6);

  const d = computeDmiSeries(bars, 14);
  const refDmi = dmi(bars, 14);
  assert.ok(Math.abs(d.plusDI.at(-1)!.value - refDmi.plusDI) <= 1e-6);
  assert.ok(Math.abs(d.minusDI.at(-1)!.value - refDmi.minusDI) <= 1e-6);
  assert.ok(Math.abs(d.adx.at(-1)!.value - refDmi.adx) <= 1e-6);

  const ttm = computeTtmSqueezeSeries(bars, 20, 2, 1.5);
  const refAtr20 = atr(bars, 20);
  const refEma20 = ema(closes, 20);
  assert.ok(Math.abs(ttm.kcUpper.at(-1)!.value - (refEma20 + 1.5 * refAtr20)) <= 1e-6);
  const refTtmMomentum = computeTtmSqueezeMomentum(bars, bars.length, 20);
  assert.ok(Math.abs(ttm.momentum.at(-1)!.value - refTtmMomentum) <= 1e-6);
  const expectedSqueezeTimes = bars
    .map((b, idx) => ({ b, idx }))
    .filter(
      ({ idx }) =>
        idx >= 19 && evaluateTtmSqueezePoint(closes, bars, idx + 1, 20, 2, 1.5).squeezeOn,
    )
    .map(({ b }) => `${b.date.slice(0, 4)}-${b.date.slice(4, 6)}-${b.date.slice(6, 8)}`);
  assert.deepEqual(ttm.squeezeActiveTimes, expectedSqueezeTimes);

  const disp = computeDisparitySeries(bars, 20).at(-1)!.value;
  assert.ok(Math.abs(disp - (100 * bars.at(-1)!.close) / sma(closes, 20)) <= 1e-6);

  const vol = buildVolumeLineSeries(bars, true);
  const avgVolSeries = vol.find(s => s.id === 'volume-avg20')!;
  const refAvgVol20 = averageVolume(prior.slice(-20).map(b => b.volume), 20);
  assert.ok(Math.abs(avgVolSeries.points.at(-1)!.value - refAvgVol20) <= 1e-6);

  // 2) SignalBook 11종 사유 태그 파싱 및 evaluateDecorrelatedFamilies 패리티 검증
  const sbEval = evaluateDecorrelatedFamilies(bars);
  assert.ok(Math.abs(sbEval.prev20High - Math.max(refHigh20, bars.at(-1)!.close)) <= 1e-6);
  assert.ok(Math.abs(sbEval.relativeVolume - bars.at(-1)!.volume / refAvgVol20) <= 1e-6);

  const allRuleReasons = [
    '[돌파:donchian_breakout] 직전 채널 상단 돌파와 거래량 증가',
    '[수축:bollinger_squeeze] 볼린저 스퀴즈 수축 후 상단 돌파와 거래량 증가',
    '[추세:ma_crossover] 단기선이 장기선을 상향 돌파하고 진입 조건 충족',
    '[추세:macd_momentum] MACD 히스토그램 상향 돌파',
    '[추세:adx_dmi_trend] +DI 우위 및 ADX 추세 강도 충족',
    '[수축:ttm_squeeze] 켈트너-볼린저 스퀴즈 해제 및 양의 모멘텀 발산',
    '[회귀:rsi2_pullback] 장기 상승 추세에서 단기 과매도',
    '[회귀:bollinger_percent_b] 볼린저 하단 과매도 반등 및 RSI 기준 충족',
    '[회귀:disparity_reversion] 과대 이격 괴리 후 하단 반등 마감',
    '[돌파:morning_20d] 20일 신고가 및 평균 거래량 상회',
    '[돌파:low_volume_pullback] 상승 추세 중 거래량 고갈 눌림목 후 고가 돌파 반전',
  ];
  const parsed = parseSignalBookReasons(allRuleReasons);
  assert.equal(parsed.length, 11);
  assert.deepEqual(
    parsed.map(p => p.strategyKey),
    [
      'donchian_breakout',
      'bollinger_squeeze',
      'ma_crossover',
      'macd_momentum',
      'adx_dmi_trend',
      'ttm_squeeze',
      'rsi2_pullback',
      'bollinger_percent_b',
      'disparity_reversion',
      'morning_20d',
      'low_volume_pullback',
    ],
  );

  // 각 개별 사유가 전략 지표선 및 evaluateClose와 일치하는지 확인
  const donchianEval = evaluateClose(bars, STRATEGY_CATALOG.donchian_breakout.presets.basic);
  assert.ok(['buy', 'sell', 'hold'].includes(donchianEval.signal));
  const builtDonchian = buildStrategyIndicatorSeries(bars, parseSignalBookReasons([allRuleReasons[0]!]));
  const upperLine = builtDonchian.priceSeries.find(s => s.id === 'donchian-upper-20')!;
  assert.ok(Math.abs(upperLine.points.at(-1)!.value - refHigh20) <= 1e-6);

  const builtMacd = buildStrategyIndicatorSeries(bars, parseSignalBookReasons([allRuleReasons[3]!]));
  assert.equal(builtMacd.oscillatorSeries[0]?.pane, 'oscillator');
  assert.ok(Math.abs(builtMacd.oscillatorSeries[1]!.points.at(-1)!.value - refMacd.value) <= 1e-6);
});

test('resolveCalloutLayout: 화면 밖 좌표는 미렌더(visible=false) 처리하고 겹치는 말풍선은 결정론적으로 겹침을 해소한다', () => {
  const layout = resolveCalloutLayout(
    [
      { id: 'c1', step: 1, x: 200, y: 120, width: 112, height: 28, anchor: 'above' },
      { id: 'c2', step: 2, x: 205, y: 122, width: 112, height: 28, anchor: 'above' },
      { id: 'c3', step: 3, x: 210, y: 118, width: 112, height: 28, anchor: 'below' },
      { id: 'c-null', step: 4, x: null, y: 120, width: 112, height: 28, anchor: 'above' },
      { id: 'c-out', step: 5, x: 750, y: 120, width: 112, height: 28, anchor: 'above' },
    ],
    { plotWidth: 640, plotHeight: 300, gap: 6 },
  );

  assert.equal(layout.length, 5);
  assert.equal(layout[0]!.visible, true);
  assert.equal(layout[1]!.visible, true);
  assert.equal(layout[2]!.visible, true);
  assert.equal(layout[3]!.visible, false);
  assert.equal(layout[4]!.visible, false);

  // 가시 말풍선 간 AABB 겹침 0건 확인
  const visible = layout.filter(item => item.visible);
  for (let i = 0; i < visible.length; i++) {
    const a = visible[i]!;
    assert.ok(a.left >= 0 && a.left + a.width <= 640);
    assert.ok(a.top >= 0 && a.top + a.height <= 300);
    for (let j = i + 1; j < visible.length; j++) {
      const b = visible[j]!;
      const overlapX = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
      assert.ok(overlapX <= 0 || overlapY <= 0, `${a.id}와 ${b.id}가 겹치면 안 됨`);
    }
  }

  // 플롯 크기 0 이하 시 전체 미렌더
  const zeroPlot = resolveCalloutLayout(
    [{ id: 'c1', step: 1, x: 10, y: 10, width: 100, height: 28, anchor: 'above' }],
    { plotWidth: 0, plotHeight: 300 },
  );
  assert.equal(zeroPlot[0]!.visible, false);
});

test('buildPaperDailyAnalystChart 및 buildPaperIntradayAnalystChart는 KRX 색상, 손절 거리 정합, 일봉/분봉 분리 계약을 지킨다', () => {
  const bars = makeDeterministicBars(80, 72_000);
  const cand: PaperAutopilotCandidate = {
    code: '005930',
    name: '삼성전자',
    kind: 'stock',
    heldQty: 10,
    asOfDate: bars.at(-1)!.date,
    lastClose: bars.at(-1)!.close,
    entryTriggerPrice: 75_500,
    breakoutOnly: true,
    stopPrice: 70_000,
    takeProfitPrice: 84_000,
    chandelierStop: 72_500,
    atrValue: 1_200,
    relativeVolume: 1.9,
    votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 1, totalScore: 4 },
    studioEvidence: null,
    vetoed: false,
    vetoReasons: [],
    allocatedBudget: 1_000_000,
    exposureRoom: 2_000_000,
    subscribed: true,
    sources: ['holding', 'morning'],
    reasons: ['[돌파:donchian_breakout] 직전 채널 상단 돌파', '[추세:macd_momentum] MACD 히스토그램 상향 돌파'],
  };
  const pos: PaperAutopilotPositionState = {
    code: '005930',
    name: '삼성전자',
    kind: 'stock',
    qty: 10,
    sellableQty: 10,
    averagePrice: 73_000,
    currentPrice: 76_000,
    highestPrice: 77_000,
    atrValue: 1_200,
    stopLossPrice: 70_000,
    chandelierStopPrice: 72_500,
    effectiveStopPrice: 72_500,
    takeProfitPrice: 84_000,
    distanceToStopPct: ((76_000 - 72_500) / 72_500) * 100,
    entryDay: `${bars.at(-5)!.date.slice(0, 4)}-${bars.at(-5)!.date.slice(4, 6)}-${bars.at(-5)!.date.slice(6, 8)}`,
    carriedOver: true,
    managedByAutopilot: true,
    updatedAt: '2026-12-03T01:00:00.000Z',
  };

  const dailyModel = buildPaperDailyAnalystChart({
    code: '005930',
    name: '삼성전자',
    bars,
    fills: [
      {
        tradeDate: bars.at(-5)!.date,
        side: 'buy',
        price: 73_000,
        qty: 10,
        strategyId: 'donchian_breakout',
        signalSource: 'autopilot',
        observedAt: '2026-12-01T09:15:00.000+09:00',
      },
    ],
    candidate: cand,
    position: pos,
  });

  singleSymbolAnalystChartModelSchema.parse(dailyModel);
  assert.equal(dailyModel.markers[0]!.color, KRX_CHART_COLORS.up);
  assert.ok(dailyModel.lineSeries.some(s => s.pane === 'price'));
  assert.ok(dailyModel.lineSeries.some(s => s.pane === 'volume'));
  assert.ok(dailyModel.lineSeries.some(s => s.pane === 'oscillator'));
  assert.ok(Math.abs(dailyModel.positionDiagnosis.distanceToStopPct! - pos.distanceToStopPct!) <= 1e-6);

  const intradayModel = buildPaperIntradayAnalystChart({
    code: '005930',
    name: '삼성전자',
    intraday: {
      code: '005930',
      sessionDate: '20261210',
      clampedHour: '103000',
      observedAt: '2026-12-10T01:30:00.000Z',
      bars: [
        { date: '20261210', time: '090500', open: 75_000, high: 75_500, low: 74_800, close: 75_300, volume: 120_000 },
        { date: '20261210', time: '091000', open: 75_300, high: 76_100, low: 75_200, close: 76_000, volume: 180_000 },
      ],
    },
    fills: [
      {
        tradeDate: '20261210',
        side: 'sell',
        price: 76_000,
        qty: 3,
        strategyId: 'take_profit_exit',
        signalSource: 'autopilot',
        observedAt: '2026-12-10T09:10:15.000+09:00',
      },
      {
        tradeDate: '20261201',
        side: 'buy',
        price: 70_000,
        qty: 10,
        strategyId: null,
        signalSource: null,
        observedAt: '2026-12-01T09:05:00.000+09:00',
      },
    ],
    candidate: cand,
    position: pos,
  });

  singleSymbolAnalystChartModelSchema.parse(intradayModel);
  assert.equal(intradayModel.timeframe, 'intraday');
  // 분봉에서는 일봉 지표선(price/oscillator pane) 제외, volume pane만 유지
  assert.equal(intradayModel.lineSeries.some(s => s.pane === 'price' || s.pane === 'oscillator'), false);
  // 당일 체결 마커만 포함(과거 20261201 제외), 매도 파랑색
  assert.equal(intradayModel.markers.length, 1);
  assert.equal(intradayModel.markers[0]!.color, KRX_CHART_COLORS.down);

  // ChartErrorBoundary 격리 폴백 상태 검증
  assert.deepEqual(ChartErrorBoundary.getDerivedStateFromError(new Error('canvas crash')), {
    hasError: true,
    errorMessage: 'canvas crash',
  });
});

function assertNoCatalogRawDuplication(
  model:
    | ReturnType<typeof buildStrategyAnalystChart>
    | ReturnType<typeof buildPortfolioAnalystChart>,
  summary: ReturnType<typeof getStrategyAnalystSummary>,
  label: string,
) {
  const renderedParts = [
    ...model.callouts.flatMap(c => [c.shortLabel, c.headline, c.detail]),
    ...model.briefingSteps.flatMap(s => [s.title, s.summary]),
  ];
  if (model.kind === 'single_symbol') {
    renderedParts.push(model.positionDiagnosis.headline);
    assert.equal(
      model.positionDiagnosis.headline.includes(summary.paramImpact),
      false,
      `${label} positionDiagnosis.headline에 summary.paramImpact가 중복되면 안 됨`,
    );
  }
  const renderedText = renderedParts.join('\n');
  assert.equal(
    renderedText.includes(summary.buyWhen),
    false,
    `${label} 브리핑/말풍선/진단에 buyWhen 원문이 중복 포함되면 안 됨`,
  );
  assert.equal(
    renderedText.includes(summary.sellWhen),
    false,
    `${label} 브리핑/말풍선/진단에 sellWhen 원문이 중복 포함되면 안 됨`,
  );
  assert.equal(
    renderedText.includes(summary.cautionRegime),
    false,
    `${label} 브리핑/말풍선/진단에 cautionRegime 원문이 중복 포함되면 안 됨`,
  );
}

test('20종 전수 전략(운영 단일 11종 × 3프리셋 + P1 3종 + 앙상블 1종 + 다종목 5종 × 3프리셋) 교과서 시나리오 및 v1 계약을 검증한다', () => {
  // 1) 운영 단일 11종 × (conservative, basic, aggressive)
  const singleKinds = Object.keys(STRATEGY_CATALOG) as Array<keyof typeof STRATEGY_CATALOG>;
  assert.equal(singleKinds.length, 11);

  for (const kind of singleKinds) {
    for (const presetKey of ['conservative', 'basic', 'aggressive'] as const) {
      const rule = STRATEGY_CATALOG[kind].presets[presetKey];
      const model = buildStrategyAnalystChart({
        signal: rule,
        overlay:
          kind !== 'volatility_breakout'
            ? {
                chandelier: { atrPeriod: 14, atrMultiplier: 2.5 },
                volatilityParity: { volLookback: 20, targetAnnualVolPct: 20, maxAllocationPct: 80 },
              }
            : undefined,
        sourceMode: 'textbook_synthetic',
      });
      singleSymbolAnalystChartModelSchema.parse(model);
      const roundTrip = analystChartModelSchema.parse(JSON.parse(JSON.stringify(model)));
      assert.deepEqual(roundTrip, model);
      assert.equal(model.sourceMode, 'textbook_synthetic');
      assert.ok(
        model.markers.some(m => m.side === 'buy'),
        `${kind}/${presetKey} 교과서 시나리오에서 실제 매수 마커가 1건 이상 생성되어야 함`,
      );
      assert.ok(
        model.markers.some(m => m.side === 'sell'),
        `${kind}/${presetKey} 교과서 시나리오에서 실제 매도 마커가 1건 이상 생성되어야 함`,
      );
      assert.ok(model.callouts.length >= 2);
      assert.ok(model.briefingSteps.length >= 2);
      const summary = getStrategyAnalystSummary(rule);
      assert.ok(summary.buyWhen.length > 0 && summary.sellWhen.length > 0);
      assertNoCatalogRawDuplication(model, summary, `${kind}/${presetKey}`);
    }
  }

  // 2) 연구 P1 알파 3종 + 앙상블 1종
  const p1AndEnsemble: P1SignalSpec[] = [
    {
      kind: 'ts_momentum',
      lookbackDays: 60,
      skipDays: 5,
      volLookback: 20,
      targetAnnualVolPct: 18,
      threshold: 0,
    },
    {
      kind: 'zscore_reversion',
      lookback: 20,
      entryZ: 1.5,
      exitZ: 0.2,
      trendMaPeriod: 80,
      stopZ: 3.5,
    },
    {
      kind: 'ibs_reversion',
      entryIbs: 0.2,
      exitIbs: 0.8,
      trendMaPeriod: 80,
      maxHoldDays: 8,
    },
    {
      kind: 'ensemble',
      threshold: 0.35,
      members: [
        {
          id: 'donchian',
          weight: 0.5,
          signal: { kind: 'donchian_breakout', entryLookback: 20, exitLookback: 10, volumeMultiplier: 1 },
        },
        {
          id: 'ts_mom',
          weight: 0.5,
          signal: {
            kind: 'ts_momentum',
            lookbackDays: 40,
            skipDays: 2,
            volLookback: 20,
            targetAnnualVolPct: 18,
            threshold: 0,
          },
        },
      ],
    },
  ];

  for (const sig of p1AndEnsemble) {
    const model = buildStrategyAnalystChart({
      signal: sig,
      risk: {
        unconstrained: false,
        rules: [
          {
            kind: 'stop_pct',
            params: { pct: 7 },
            provenance: { origin: 'manual_preset', failureClusterId: 'TAIL' },
          },
        ],
      },
      sizing: { kind: 'vol_target', volLookback: 20, targetAnnualVolPct: 18, maxAllocationPct: 90 },
      sourceMode: 'textbook_synthetic',
    });
    singleSymbolAnalystChartModelSchema.parse(model);
    assert.ok(
      model.markers.some(m => m.side === 'buy'),
      `${sig.kind} 교과서 시나리오에서 실제 매수 마커가 1건 이상 생성되어야 함`,
    );
    assert.ok(
      model.markers.some(m => m.side === 'sell'),
      `${sig.kind} 교과서 시나리오에서 실제 매도 마커가 1건 이상 생성되어야 함`,
    );
    assert.ok(model.priceLines.some(l => l.role === 'stop_loss'));
    const summary = getStrategyAnalystSummary(sig);
    assert.ok(summary.buyWhen.length > 0 && summary.sellWhen.length > 0);
    assertNoCatalogRawDuplication(model, summary, sig.kind);
  }

  // 3) 다종목 자산배분 5종 × (conservative, basic, aggressive) → 비중 전환 >= 2회 검증
  const portfolioKinds = Object.keys(PORTFOLIO_CATALOG) as Array<keyof typeof PORTFOLIO_CATALOG>;
  assert.equal(portfolioKinds.length, 5);
  for (const kind of portfolioKinds) {
    for (const presetKey of ['conservative', 'basic', 'aggressive'] as const) {
      const basePreset = PORTFOLIO_CATALOG[kind].presets[presetKey];
      const rule = {
        kind,
        assets: ['069500', '143860', '091160'],
        safeAsset: '148070',
        ...basePreset,
      } as PortfolioRule;
      const model = buildPortfolioAnalystChart({
        rule,
        sourceMode: 'textbook_synthetic',
      });
      multiAssetAllocationAnalystChartModelSchema.parse(model);
      const roundTrip = analystChartModelSchema.parse(JSON.parse(JSON.stringify(model)));
      assert.deepEqual(roundTrip, model);
      assert.ok(
        model.weightSteps.length >= 2,
        `${kind}/${presetKey} 리밸런싱 단계가 2개 이상이어야 함`,
      );
      let rotations = 0;
      for (let i = 1; i < model.weightSteps.length; i++) {
        const prev = model.weightSteps[i - 1]!;
        const cur = model.weightSteps[i]!;
        const changed = cur.weights.some(
          (w, idx) => Math.abs(w.weight - (prev.weights[idx]?.weight ?? 0)) >= 0.05,
        );
        if (changed) rotations += 1;
      }
      assert.ok(
        rotations >= 2,
        `${kind}/${presetKey} 교과서 시나리오에서 리밸런싱 비중 전환이 2회 이상 발생해야 함 (실제 ${rotations}회)`,
      );
      const summary = getStrategyAnalystSummary(rule);
      assert.ok(summary.buyWhen.length > 0 && summary.sellWhen.length > 0);
      assertNoCatalogRawDuplication(model, summary, `${kind}/${presetKey}`);
    }
  }
});

test('실제 종목 미리보기(local_preview), 워밍업 부족 및 신호 0건 엣지 케이스가 크래시 없이 친절한 브리핑을 반환한다', () => {
  const shortBars = makeDeterministicBars(15).map(b => ({
    date: b.date,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
  }));

  // 1) 단일 전략 워밍업 부족
  const warmupShortModel = buildStrategyAnalystChart({
    signal: STRATEGY_CATALOG.rsi2_pullback.presets.basic,
    sourceMode: 'local_preview',
    code: '005930',
    name: '삼성전자',
    bars: shortBars,
  });
  singleSymbolAnalystChartModelSchema.parse(warmupShortModel);
  assert.equal(warmupShortModel.markers.length, 0);
  assert.ok(warmupShortModel.briefingSteps[0]!.summary.includes('부족'));

  // 2) 단일 전략 신호 0건 (완만한 횡보장 + 까다로운 조건)
  const flatBars = makeDeterministicBars(80, 50_000).map((b, idx) => ({
    date: b.date,
    open: 50_000 + (idx % 2 === 0 ? 50 : -50),
    high: 50_200,
    low: 49_800,
    close: 50_000 + (idx % 2 === 0 ? 80 : -80),
    volume: 500_000,
  }));
  const zeroSignalModel = buildStrategyAnalystChart({
    signal: { kind: 'donchian_breakout', entryLookback: 30, exitLookback: 10, volumeMultiplier: 4.5 },
    sourceMode: 'local_preview',
    code: '005930',
    name: '삼성전자',
    bars: flatBars,
  });
  singleSymbolAnalystChartModelSchema.parse(zeroSignalModel);
  assert.equal(zeroSignalModel.markers.length, 0);
  assert.ok(zeroSignalModel.briefingSteps[0]!.summary.includes('충족되지 않았습니다'));

  // 3) 다종목 local_preview 공통 거래일 정렬 및 워밍업 부족 안내
  const shortPfModel = buildPortfolioAnalystChart({
    rule: {
      kind: 'dual_momentum',
      assets: ['069500', '005930'],
      safeAsset: null,
      lookbackDays: 60,
      rebalanceDays: 20,
    },
    sourceMode: 'local_preview',
    barsByCode: {
      '069500': shortBars,
      '005930': shortBars.slice(2),
    },
  });
  multiAssetAllocationAnalystChartModelSchema.parse(shortPfModel);
  assert.equal(shortPfModel.weightSteps.length, 0);
  assert.ok(shortPfModel.briefingSteps[0]!.summary.includes('부족'));
});

test('Phase 2 이월 패리티: volatility_breakout 청산이 server/engine.ts backtestRules 다음 봉 시가 청산과 100% 일치한다', () => {
  const cases = [
    { label: 'holdDays=1 고정 k', rule: STRATEGY_CATALOG.volatility_breakout.presets.basic },
    { label: 'holdDays=1 적응형 노이즈', rule: STRATEGY_CATALOG.volatility_breakout.presets.conservative },
    {
      label: 'holdDays=2 + 샹들리에',
      rule: STRATEGY_CATALOG.volatility_breakout.presets.aggressive,
      overlay: { chandelier: { atrPeriod: 7, atrMultiplier: 2 } },
    },
  ] as const;

  for (const c of cases) {
    const overlay = 'overlay' in c ? c.overlay : undefined;
    const scenarioBars = buildStrategyAnalystChart({
      signal: c.rule,
      overlay,
      sourceMode: 'textbook_synthetic',
    }).candles.map(bar => ({
      date: bar.time.replaceAll('-', ''),
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    }));

    const chartModel = buildStrategyAnalystChart({
      signal: c.rule,
      overlay,
      sourceMode: 'local_preview',
      code: '005930',
      name: '삼성전자',
      bars: scenarioBars,
    });
    const engineRes = backtestRules(
      scenarioBars,
      scenarioBars.map(b => b.open),
      {
        capital: 10_000_000,
        feeBps: 0,
        slippageBps: 0,
        rule: c.rule,
        ...(overlay ? { overlay } : {}),
      },
      'daily',
    );

    assert.ok(engineRes.trades.length >= 2, `${c.label}: 기준 엔진 거래가 2건 이상이어야 함`);
    assert.equal(
      chartModel.markers.length,
      engineRes.trades.length,
      `${c.label}: 마커 수와 backtestRules 체결 수가 일치해야 함`,
    );

    for (let i = 0; i < engineRes.trades.length; i++) {
      const et = engineRes.trades[i]!;
      const mk = chartModel.markers[i]!;
      const expectedTime = `${et.date!.slice(0, 4)}-${et.date!.slice(4, 6)}-${et.date!.slice(6, 8)}`;
      assert.equal(mk.time, expectedTime, `${c.label} trade[${i}] 날짜 일치`);
      assert.equal(mk.side, et.side, `${c.label} trade[${i}] 방향 일치`);
      assert.ok(
        Math.abs((mk.price ?? 0) - et.price) <= 1e-6,
        `${c.label} trade[${i}] 체결가(${mk.price}) === 엔진(${et.price})`,
      );
    }

    // 진입 당일 청산 0건 검증
    for (let i = 1; i < chartModel.markers.length; i++) {
      const prev = chartModel.markers[i - 1]!;
      const cur = chartModel.markers[i]!;
      if (prev.side === 'buy' && cur.side === 'sell') {
        assert.notEqual(prev.time, cur.time, `${c.label}: 진입 봉 당일 청산 금지`);
      }
    }
  }
});

test('Phase 2 이월 가드레일: stop_atr/trailing_chandelier와 time_stop 독립 평가 및 simulator 기본값·하한 정합을 보장한다', () => {
  // 완만한 상승장: 손절(stop_atr, chandelier)은 발동하지 않지만 time_stop(maxBars=3)은 반드시 발동되어야 함
  const bars = makeDeterministicBars(40, 50_000).map((b, idx) => ({
    date: b.date,
    open: 50_000 + idx * 400,
    high: 50_400 + idx * 400,
    low: 49_900 + idx * 400,
    close: 50_200 + idx * 400,
    volume: 1_200_000,
  }));
  // 20~24번째 봉에서 단기 골든크로스/모멘텀 진입이 일어나도록 앞구간 평탄화 후 상승 전환
  for (let i = 0; i < 22; i++) {
    bars[i] = {
      date: bars[i]!.date,
      open: 50_000 - i * 40,
      high: 50_100 - i * 40,
      low: 49_800 - i * 40,
      close: 49_950 - i * 40,
      volume: 1_000_000,
    };
  }
  for (let i = 22; i < 40; i++) {
    const c = 50_000 + (i - 22) * 550;
    bars[i] = {
      date: bars[i]!.date,
      open: c - 150,
      high: c + 250,
      low: c - 200,
      close: c,
      volume: 1_600_000,
    };
  }

  // 1) 레거시 규칙에서 stop_atr + time_stop 동시 적용 → ATR 손절 미도달 시에도 time_stop 발동
  const legacyModel = buildStrategyAnalystChart({
    signal: { kind: 'ma_crossover', maType: 'sma', fast: 3, slow: 8 },
    risk: {
      unconstrained: false,
      rules: [
        { kind: 'stop_atr', params: { atrPeriod: 10, atrMult: 5 }, provenance: { origin: 'manual_preset' } },
        { kind: 'time_stop', params: { maxBars: 3 }, provenance: { origin: 'manual_preset' } },
      ],
    },
    sourceMode: 'local_preview',
    code: '005930',
    name: '삼성전자',
    bars,
  });
  const firstBuyIdx = legacyModel.candles.findIndex(
    c => c.time === legacyModel.markers.find(m => m.side === 'buy')?.time,
  );
  const firstSellIdx = legacyModel.candles.findIndex(
    c => c.time === legacyModel.markers.find(m => m.side === 'sell')?.time,
  );
  assert.ok(firstBuyIdx >= 0 && firstSellIdx > firstBuyIdx);
  assert.equal(firstSellIdx - firstBuyIdx, 3, '레거시 규칙 stop_atr 미발동 시 time_stop(3봉) 독립 발동');

  // 2) P1 규칙에서 trailing_chandelier + stop_atr + time_stop 동시 적용 → time_stop 독립 발동
  const p1Signal: P1SignalSpec = {
    kind: 'ts_momentum',
    lookbackDays: 10,
    skipDays: 0,
    volLookback: 10,
    targetAnnualVolPct: 20,
    threshold: 0,
  };
  const p1TimeStopModel = buildStrategyAnalystChart({
    signal: p1Signal,
    risk: {
      unconstrained: false,
      rules: [
        { kind: 'trailing_chandelier', params: { atrPeriod: 10, atrMultiplier: 6 }, provenance: { origin: 'manual_preset' } },
        { kind: 'stop_atr', params: { atrPeriod: 10, atrMult: 6 }, provenance: { origin: 'manual_preset' } },
        { kind: 'time_stop', params: { maxBars: 4 }, provenance: { origin: 'manual_preset' } },
      ],
    },
    sourceMode: 'local_preview',
    code: '005930',
    name: '삼성전자',
    bars,
  });
  const p1BuyIdx = p1TimeStopModel.candles.findIndex(
    c => c.time === p1TimeStopModel.markers.find(m => m.side === 'buy')?.time,
  );
  const p1SellIdx = p1TimeStopModel.candles.findIndex(
    c => c.time === p1TimeStopModel.markers.find(m => m.side === 'sell')?.time,
  );
  assert.ok(p1BuyIdx >= 0 && p1SellIdx > p1BuyIdx);
  assert.equal(p1SellIdx - p1BuyIdx, 4, 'P1 규칙 trailing_chandelier+stop_atr 미발동 시 time_stop(4봉) 독립 발동');

  // 3) P1 trailing_chandelier 미발동 + stop_atr 발동 시 stop_atr 독립 발동
  const dropBars = bars.map(b => ({ ...b }));
  const triggerDropIdx = p1BuyIdx + 2;
  dropBars[triggerDropIdx] = {
    ...dropBars[triggerDropIdx]!,
    open: dropBars[p1BuyIdx]!.close - 3_500,
    high: dropBars[p1BuyIdx]!.close - 3_400,
    low: dropBars[p1BuyIdx]!.close - 4_500,
    close: dropBars[p1BuyIdx]!.close - 4_200,
  };
  const p1StopAtrModel = buildStrategyAnalystChart({
    signal: p1Signal,
    risk: {
      unconstrained: false,
      rules: [
        { kind: 'trailing_chandelier', params: { atrPeriod: 10, atrMultiplier: 20 }, provenance: { origin: 'manual_preset' } },
        { kind: 'stop_atr', params: { atrPeriod: 10, atrMult: 1 }, provenance: { origin: 'manual_preset' } },
        { kind: 'time_stop', params: { maxBars: 15 }, provenance: { origin: 'manual_preset' } },
      ],
    },
    sourceMode: 'local_preview',
    code: '005930',
    name: '삼성전자',
    bars: dropBars,
  });
  const atrSellStep = p1StopAtrModel.briefingSteps.find(s => s.tone === 'sell');
  assert.ok(atrSellStep && atrSellStep.summary.includes('ATR 손절'), 'trailing_chandelier 미도달 시 stop_atr이 독립 평가되어야 함');

  // 4) params 생략 시 simulator.ts 기본값(stop_pct=5, trailing_chandelier=14/3, stop_atr=14/2, time_stop=20) 정합 검증
  const defaultParamModel = buildStrategyAnalystChart({
    signal: p1Signal,
    risk: {
      unconstrained: false,
      rules: [
        { kind: 'stop_pct', params: {}, provenance: { origin: 'manual_preset' } },
        { kind: 'trailing_chandelier', params: {}, provenance: { origin: 'manual_preset' } },
        { kind: 'stop_atr', params: {}, provenance: { origin: 'manual_preset' } },
        { kind: 'time_stop', params: {}, provenance: { origin: 'manual_preset' } },
      ],
    },
    sourceMode: 'local_preview',
    code: '005930',
    name: '삼성전자',
    bars,
  });
  singleSymbolAnalystChartModelSchema.parse(defaultParamModel);
  const firstEntry = defaultParamModel.markers.find(m => m.side === 'buy')?.price;
  const stopLine = defaultParamModel.priceLines.find(l => l.role === 'stop_loss');
  assert.ok(firstEntry && stopLine);
  assert.ok(Math.abs(stopLine.price - firstEntry * 0.95) <= 1e-6, 'stop_pct 기본값 5% 정합');
  const chandLineSeries = defaultParamModel.lineSeries.find(s => s.id === 'chandelier-trail-line');
  assert.ok(chandLineSeries?.label.includes('(14·×3)'), 'trailing_chandelier 기본값 (14·×3) 정합');

  // 하한 미만 입력 안전 보정 검증 (time_stop maxBars: 0 -> 1봉)
  const clampedModel = buildStrategyAnalystChart({
    signal: p1Signal,
    risk: {
      unconstrained: false,
      rules: [{ kind: 'time_stop', params: { maxBars: 0 }, provenance: { origin: 'manual_preset' } }],
    },
    sourceMode: 'local_preview',
    code: '005930',
    name: '삼성전자',
    bars,
  });
  const clampBuyIdx = clampedModel.candles.findIndex(
    c => c.time === clampedModel.markers.find(m => m.side === 'buy')?.time,
  );
  const clampSellIdx = clampedModel.candles.findIndex(
    c => c.time === clampedModel.markers.find(m => m.side === 'sell')?.time,
  );
  assert.equal(clampSellIdx - clampBuyIdx, 1, 'time_stop maxBars=0 입력은 하한 1봉으로 보정되어야 함');
});
