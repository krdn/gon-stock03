import { PORTFOLIO_CATALOG, targetWeights, type PortfolioRule } from '../portfolio-rules.ts';
import {
  ANALYST_CHART_SCHEMA_VERSION,
  type MultiAssetAllocationAnalystChartModel,
  type SingleSymbolAnalystChartModel,
} from './contract.ts';
import { KRX_CHART_COLORS, compactDateToBusinessDay } from './indicators.ts';

/** Phase 2: 교과서 모범 돌파 패턴 (`textbook_synthetic`) 픽스처 생성. */
export function createTextbookExemplarFixture(): SingleSymbolAnalystChartModel {
  const dates = [
    '2026-11-02',
    '2026-11-03',
    '2026-11-04',
    '2026-11-05',
    '2026-11-06',
    '2026-11-09',
  ];
  const closes = [50_000, 50_200, 50_100, 50_300, 52_800, 54_100];
  const candles = dates.map((time, idx) => ({
    time,
    open: closes[idx]! - 200,
    high: closes[idx]! + 400,
    low: closes[idx]! - 400,
    close: closes[idx]!,
    volume: idx >= 4 ? 2_400_000 : 800_000,
  }));

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'single_symbol',
    code: 'SAMPLE01',
    name: '교과서 모범 돌파 패턴',
    timeframe: 'daily',
    sourceMode: 'textbook_synthetic',
    candles,
    lineSeries: [
      {
        id: 'tb-donchian-20',
        label: '돈키안 상단(20)',
        pane: 'price',
        color: KRX_CHART_COLORS.teal,
        lineStyle: 'dashed',
        lineWidth: 2,
        points: dates.map((time, idx) => ({ time, value: idx < 4 ? 51_000 : 52_800 })),
      },
      {
        id: 'tb-volume',
        label: '거래량',
        pane: 'volume',
        kind: 'histogram',
        color: KRX_CHART_COLORS.slate,
        points: candles.map(c => ({
          time: c.time,
          value: c.volume,
          color: c.close >= c.open ? KRX_CHART_COLORS.upFill : KRX_CHART_COLORS.downFill,
        })),
      },
    ],
    markers: [
      {
        id: 'tb-buy-1',
        time: '2026-11-06',
        position: 'belowBar',
        shape: 'arrowUp',
        color: KRX_CHART_COLORS.up,
        text: '모범 돌파 진입',
        side: 'buy',
        price: 52_800,
        qty: 10,
      },
    ],
    priceLines: [
      {
        id: 'tb-entry',
        price: 51_000,
        label: '돌파 기준선',
        color: KRX_CHART_COLORS.teal,
        lineStyle: 'dashed',
        role: 'entry',
      },
      {
        id: 'tb-stop',
        price: 49_200,
        label: '고정 손절선',
        color: KRX_CHART_COLORS.down,
        lineStyle: 'dashed',
        role: 'stop_loss',
      },
      {
        id: 'tb-tp',
        price: 56_800,
        label: '익절 목표가',
        color: KRX_CHART_COLORS.up,
        lineStyle: 'dashed',
        role: 'take_profit',
      },
    ],
    zones: [
      {
        id: 'tb-squeeze-zone',
        startTime: '2026-11-02',
        endTime: '2026-11-05',
        label: '변동성 수축 구간',
        tone: 'squeeze',
        calloutStep: 1,
      },
      {
        id: 'tb-breakout-zone',
        startTime: '2026-11-06',
        endTime: '2026-11-09',
        label: '거래량 동반 돌파',
        tone: 'breakout',
        calloutStep: 2,
      },
    ],
    callouts: [
      {
        step: 1,
        id: 'tb-callout-1',
        time: '2026-11-04',
        price: 50_500,
        shortLabel: '① 박스권 수축',
        headline: '저변동성 수축 구간 형성',
        detail: '평균 거래량 이하에서 가격 진폭이 축소되며 돌파 에너지를 축적했습니다.',
        tone: 'watch',
        anchor: 'above',
      },
      {
        step: 2,
        id: 'tb-callout-2',
        time: '2026-11-06',
        price: 52_800,
        shortLabel: '② 모범 돌파',
        headline: '거래량 3배 동반 상단 돌파',
        detail: '돈키안 상단선 돌파와 동시에 거래량이 급증한 전형적 모범 진입 사례입니다.',
        tone: 'buy',
        anchor: 'below',
      },
    ],
    briefingSteps: [
      {
        step: 1,
        title: '저변동성 수축 구간 형성',
        summary: '4거래일 연속 좁은 가격 폭 안에서 매물이 소화되었습니다.',
        metricBadge: '수축 완료',
        tone: 'watch',
        targetTime: '2026-11-04',
        targetPrice: 50_500,
        zoneId: 'tb-squeeze-zone',
      },
      {
        step: 2,
        title: '거래량 3배 동반 상단 돌파',
        summary: '돌파 기준선(51,000원) 상향 돌파 후 추세 안착을 확인했습니다.',
        metricBadge: '거래량 3.0x',
        tone: 'buy',
        targetTime: '2026-11-06',
        targetPrice: 52_800,
        zoneId: 'tb-breakout-zone',
      },
    ],
    positionDiagnosis: {
      stageLabel: '모범 돌파 사례',
      headline: '수축 이후 거래량 동반 돌파 모범 패턴',
      currentPrice: 54_100,
      entryTriggerPrice: 51_000,
      avgEntryPrice: 52_800,
      stopPrice: 49_200,
      chandelierStopPrice: null,
      effectiveStopPrice: 49_200,
      takeProfitPrice: 56_800,
      distanceToEntryPct: 6.08,
      distanceToStopPct: 9.96,
      distanceToTakeProfitPct: 4.99,
      riskRewardRatio: 1.11,
      strategyTags: ['돈키안 돌파'],
    },
  };
}

/** Phase 2: 교과서 속임수(False Breakout) 패턴 (`textbook_synthetic`) 픽스처 생성. */
export function createTextbookFakeoutFixture(): SingleSymbolAnalystChartModel {
  const dates = ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'];
  const bars = [
    { open: 60_000, high: 60_400, low: 59_700, close: 60_100, volume: 700_000 },
    { open: 60_200, high: 62_000, low: 60_000, close: 60_500, volume: 650_000 },
    { open: 60_400, high: 60_600, low: 58_900, close: 59_100, volume: 1_200_000 },
    { open: 59_000, high: 59_200, low: 57_800, close: 58_000, volume: 1_500_000 },
  ];

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'single_symbol',
    code: 'SAMPLE02',
    name: '교과서 속임수 돌파 패턴',
    timeframe: 'daily',
    sourceMode: 'textbook_synthetic',
    candles: bars.map((b, idx) => ({ time: dates[idx]!, ...b })),
    lineSeries: [
      {
        id: 'fk-resistance',
        label: '직전 저항선',
        pane: 'price',
        color: KRX_CHART_COLORS.amber,
        lineStyle: 'dashed',
        lineWidth: 1,
        points: dates.map(time => ({ time, value: 61_500 })),
      },
    ],
    markers: [],
    priceLines: [
      {
        id: 'fk-stop',
        price: 58_500,
        label: '속임수 손절 경계',
        color: KRX_CHART_COLORS.down,
        lineStyle: 'dashed',
        role: 'stop_loss',
      },
    ],
    zones: [
      {
        id: 'fk-caution-zone',
        startTime: '2026-11-11',
        endTime: '2026-11-13',
        label: '거래량 미동반 되밀림 주의',
        tone: 'caution',
        calloutStep: 1,
      },
    ],
    callouts: [
      {
        step: 1,
        id: 'fk-callout-1',
        time: '2026-11-11',
        price: 62_000,
        shortLabel: '① 윗꼬리 속임수',
        headline: '거래량 부족 장중 돌파 실패',
        detail: '저항선(61,500원)을 장중 상회했으나 거래량 감소로 종가 안착에 실패했습니다.',
        tone: 'caution',
        anchor: 'above',
      },
    ],
    briefingSteps: [
      {
        step: 1,
        title: '거래량 부족 장중 돌파 실패',
        summary: '윗꼬리 반락 이후 손절 경계선(58,500원) 하향 이탈에 주의해야 합니다.',
        metricBadge: '속임수 주의',
        tone: 'caution',
        targetTime: '2026-11-11',
        targetPrice: 62_000,
        zoneId: 'fk-caution-zone',
      },
    ],
    positionDiagnosis: {
      stageLabel: '속임수 주의 사례',
      headline: '거래량 미동반 저항선 윗꼬리 되밀림 경보',
      currentPrice: 58_000,
      entryTriggerPrice: 61_500,
      avgEntryPrice: null,
      stopPrice: 58_500,
      chandelierStopPrice: null,
      effectiveStopPrice: 58_500,
      takeProfitPrice: null,
      distanceToEntryPct: -5.69,
      distanceToStopPct: -0.85,
      distanceToTakeProfitPct: null,
      riskRewardRatio: null,
      strategyTags: ['돌파 필터 주의'],
    },
  };
}

/** Phase 2: 다종목 자산배분 5종 비중 전환 (`multi_asset_allocation`) 픽스처 생성 (`shared/portfolio-rules.ts` 직접 산출). */
export function createMultiAssetWeightRotationFixture(): MultiAssetAllocationAnalystChartModel {
  const rule: PortfolioRule = {
    kind: 'dual_momentum',
    assets: ['069500', '143860'],
    safeAsset: '148070',
    ...PORTFOLIO_CATALOG.dual_momentum.presets.aggressive,
  };
  const dates = Array.from({ length: 24 }, (_, idx) => {
    const day = idx + 1;
    return `2026-10-${String(day).padStart(2, '0')}`;
  });
  const names: Record<string, string> = {
    '069500': 'KODEX 200',
    '143860': 'TIGER 헬스케어',
    '148070': 'KOSEF 국고채10년',
  };
  const kodexCloses = dates.map((_, i) => (i === 21 ? 94 : 100 + i * 0.4));
  const healthCloses = dates.map((_, i) => (i === 21 ? 92 : 100 - i * 0.15));
  const bondCloses = dates.map((_, i) => 100 + i * 0.1);
  const legs = [
    { code: '069500', bars: kodexCloses.map(close => ({ high: close + 1, low: close - 1, close })) },
    { code: '143860', bars: healthCloses.map(close => ({ high: close + 1, low: close - 1, close })) },
    { code: '148070', bars: bondCloses.map(close => ({ high: close + 0.5, low: close - 0.5, close })) },
  ];
  const stepIndices = [20, 21, 23];
  const weightSteps = stepIndices.map(idx => {
    const res = targetWeights(legs, idx, rule);
    return {
      date: dates[idx]!,
      signalDate: dates[idx - 1],
      reason: res.reason,
      weights: ['069500', '143860', '148070'].map(code => ({
        code,
        name: names[code]!,
        weight: res.weights[code] ?? 0,
      })),
    };
  });

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'multi_asset_allocation',
    sourceMode: 'textbook_synthetic',
    title: `${PORTFOLIO_CATALOG.dual_momentum.title} 비중 전환 (공유 수식 검증)`,
    dates,
    multiLegSeries: [
      {
        code: '069500',
        name: names['069500']!,
        color: KRX_CHART_COLORS.up,
        normalizedValues: dates.map((time, idx) => ({ time, value: kodexCloses[idx]! })),
      },
      {
        code: '143860',
        name: names['143860']!,
        color: KRX_CHART_COLORS.teal,
        normalizedValues: dates.map((time, idx) => ({ time, value: healthCloses[idx]! })),
      },
      {
        code: '148070',
        name: names['148070']!,
        color: KRX_CHART_COLORS.down,
        normalizedValues: dates.map((time, idx) => ({ time, value: bondCloses[idx]! })),
      },
    ],
    weightSteps,
    callouts: [
      {
        step: 1,
        id: 'ma-callout-1',
        time: dates[21]!,
        price: bondCloses[21]!,
        shortLabel: '① 안전자산 전환',
        headline: weightSteps[1]!.reason,
        detail: '위험 자산 20일 모멘텀이 음수로 전환되어 안전자산(148070)으로 100% 대피했습니다.',
        tone: 'defense',
        anchor: 'above',
      },
    ],
    briefingSteps: [
      {
        step: 1,
        title: weightSteps[1]!.reason,
        summary: `${dates[21]!} 리밸런싱 시점에 안전자산 비중을 100%로 전환했습니다.`,
        metricBadge: '안전자산 100%',
        tone: 'defense',
        targetTime: dates[21]!,
        targetPrice: bondCloses[21]!,
      },
    ],
  };
}

/** Phase 3: 단일 백테스트 `trades` · 보유 구간 음영 (`backtest_experiment`) 픽스처 생성. */
export function createBacktestTradesFixture(input?: {
  code?: string;
  name?: string;
  trades?: readonly {
    bar: number;
    side: 'buy' | 'sell';
    price: number;
    qty: number;
    date: string;
    signalDate?: string;
    reason: string;
  }[];
}): SingleSymbolAnalystChartModel {
  const code = input?.code ?? '005930';
  const name = input?.name ?? '삼성전자';
  const dates = ['20261116', '20261117', '20261118', '20261119', '20261120', '20261123'];
  const closes = [70_000, 71_500, 73_000, 72_600, 74_500, 74_200];
  const trades = input?.trades ?? [
    {
      bar: 1,
      side: 'buy' as const,
      price: 71_000,
      qty: 10,
      date: '20261117',
      signalDate: '20261116',
      reason: '단기선이 장기선을 상향 돌파하고 진입 조건 충족',
    },
    {
      bar: 4,
      side: 'sell' as const,
      price: 74_800,
      qty: 10,
      date: '20261120',
      signalDate: '20261119',
      reason: '목표 수익 실현 및 단기 이탈 청산',
    },
  ];

  const candles = dates.map((d, idx) => ({
    time: compactDateToBusinessDay(d),
    open: closes[idx]! - 300,
    high: closes[idx]! + 600,
    low: closes[idx]! - 500,
    close: closes[idx]!,
    volume: 1_500_000 + idx * 100_000,
  }));

  const buyTrade = trades.find(t => t.side === 'buy');
  const sellTrade = trades.find(t => t.side === 'sell');
  const isProfit =
    buyTrade && sellTrade ? sellTrade.price >= buyTrade.price : true;

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'single_symbol',
    code,
    name,
    timeframe: 'daily',
    sourceMode: 'backtest_experiment',
    candles,
    lineSeries: [
      {
        id: 'bt-sma-5',
        label: 'SMA 5',
        pane: 'price',
        color: KRX_CHART_COLORS.amber,
        lineWidth: 2,
        points: candles.map(c => ({ time: c.time, value: c.close - 400 })),
      },
    ],
    markers: trades.map((t, idx) => ({
      id: `bt-trade-${idx}`,
      time: compactDateToBusinessDay(t.date),
      position: t.side === 'buy' ? ('belowBar' as const) : ('aboveBar' as const),
      shape: t.side === 'buy' ? ('arrowUp' as const) : ('arrowDown' as const),
      color: t.side === 'buy' ? KRX_CHART_COLORS.up : KRX_CHART_COLORS.down,
      text: `${t.side === 'buy' ? '매수' : '매도'} ${t.price.toLocaleString('ko-KR')}원`,
      side: t.side,
      price: t.price,
      qty: t.qty,
    })),
    priceLines: buyTrade
      ? [
          {
            id: 'bt-entry-line',
            price: buyTrade.price,
            label: '실험 진입가',
            color: KRX_CHART_COLORS.teal,
            lineStyle: 'dashed',
            role: 'entry',
          },
        ]
      : [],
    zones:
      buyTrade && sellTrade
        ? [
            {
              id: 'bt-holding-zone',
              startTime: compactDateToBusinessDay(buyTrade.date),
              endTime: compactDateToBusinessDay(sellTrade.date),
              label: isProfit ? '백테스트 수익 보유 구간' : '백테스트 손실 보유 구간',
              tone: isProfit ? 'holding_profit' : 'holding_loss',
              calloutStep: 1,
            },
          ]
        : [],
    callouts: trades.map((t, idx) => ({
      step: idx + 1,
      id: `bt-callout-${idx + 1}`,
      time: compactDateToBusinessDay(t.date),
      price: t.price,
      shortLabel: `${idx === 0 ? '①' : '②'} ${t.side === 'buy' ? '진입' : '청산'}`,
      headline: `${t.side === 'buy' ? '매수' : '매도'} 체결 ${t.price.toLocaleString('ko-KR')}원`,
      detail: t.reason,
      tone: t.side === 'buy' ? 'buy' : 'sell',
      anchor: t.side === 'buy' ? 'below' : 'above',
    })),
    briefingSteps: trades.map((t, idx) => ({
      step: idx + 1,
      title: `${t.side === 'buy' ? '매수' : '매도'} 체결 (${compactDateToBusinessDay(t.date)})`,
      summary: t.reason,
      metricBadge: `${t.price.toLocaleString('ko-KR')}원 · ${t.qty}주`,
      tone: t.side === 'buy' ? 'buy' : 'sell',
      targetTime: compactDateToBusinessDay(t.date),
      targetPrice: t.price,
      zoneId: buyTrade && sellTrade ? 'bt-holding-zone' : undefined,
    })),
    positionDiagnosis: {
      stageLabel: '백테스트 완료 실험',
      headline: `${trades.length}건 타점 검증 완료`,
      currentPrice: candles.at(-1)?.close ?? null,
      entryTriggerPrice: buyTrade?.price ?? null,
      avgEntryPrice: buyTrade?.price ?? null,
      stopPrice: null,
      chandelierStopPrice: null,
      effectiveStopPrice: null,
      takeProfitPrice: sellTrade?.price ?? null,
      distanceToEntryPct: null,
      distanceToStopPct: null,
      distanceToTakeProfitPct: null,
      riskRewardRatio: null,
      strategyTags: ['백테스트 타점'],
    },
  };
}

/** Phase 3: 다종목 백테스트 `rebalances` (`multi_asset_allocation`) 픽스처 생성. */
export function createPortfolioBacktestRebalanceFixture(input?: {
  rebalances?: readonly {
    signalDate: string;
    date: string;
    targets: readonly { code: string; weight: number }[];
    reason: string;
  }[];
}): MultiAssetAllocationAnalystChartModel {
  const rebalances = input?.rebalances ?? [
    {
      signalDate: '20261101',
      date: '20261102',
      targets: [
        { code: '069500', weight: 0.6 },
        { code: '148070', weight: 0.4 },
      ],
      reason: '상대강도 상위 069500 (한도 60%)',
    },
    {
      signalDate: '20261115',
      date: '20261116',
      targets: [
        { code: '069500', weight: 0 },
        { code: '148070', weight: 1 },
      ],
      reason: '레짐 위험회피 · 안전자산 100% 전환',
    },
  ];
  const dates = rebalances.map(r => compactDateToBusinessDay(r.date));

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'multi_asset_allocation',
    sourceMode: 'backtest_experiment',
    title: '다종목 백테스트 리밸런싱 타임라인',
    dates,
    multiLegSeries: [
      {
        code: '069500',
        name: '069500',
        color: KRX_CHART_COLORS.up,
        normalizedValues: dates.map((time, idx) => ({ time, value: 100 + idx * 2.5 })),
      },
      {
        code: '148070',
        name: '148070',
        color: KRX_CHART_COLORS.down,
        normalizedValues: dates.map((time, idx) => ({ time, value: 100 + idx * 1.1 })),
      },
    ],
    weightSteps: rebalances.map(r => ({
      date: compactDateToBusinessDay(r.date),
      signalDate: compactDateToBusinessDay(r.signalDate),
      reason: r.reason,
      weights: r.targets.map(t => ({
        code: t.code,
        name: t.code,
        weight: t.weight,
      })),
    })),
    callouts: rebalances.map((r, idx) => ({
      step: idx + 1,
      id: `pb-callout-${idx + 1}`,
      time: compactDateToBusinessDay(r.date),
      price: 100 + idx * 2.5,
      shortLabel: `① 리밸런싱 #${idx + 1}`.replace('①', idx === 0 ? '①' : '②'),
      headline: r.reason,
      detail: `${compactDateToBusinessDay(r.date)} 리밸런싱 비중 반영`,
      tone: 'defense',
      anchor: 'above',
    })),
    briefingSteps: rebalances.map((r, idx) => ({
      step: idx + 1,
      title: `리밸런싱 #${idx + 1} (${compactDateToBusinessDay(r.date)})`,
      summary: r.reason,
      tone: 'defense',
      targetTime: compactDateToBusinessDay(r.date),
      targetPrice: 100 + idx * 2.5,
    })),
  };
}
