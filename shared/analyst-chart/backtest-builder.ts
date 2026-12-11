import type {
  Experiment,
  SingleExperiment,
} from '../backtest.ts';
import {
  PORTFOLIO_CATALOG,
  portfolioCodes,
  type PortfolioRule,
} from '../portfolio-rules.ts';
import {
  STRATEGY_CATALOG,
  type ExitOverlay,
  type StrategyRule,
} from '../strategy-rules.ts';
import {
  ANALYST_CHART_SCHEMA_VERSION,
  type AnalystChartBriefingStep,
  type AnalystChartCallout,
  type AnalystChartCandle,
  type AnalystChartLineSeries,
  type AnalystChartMarker,
  type AnalystChartPoint,
  type AnalystChartPositionDiagnosis,
  type AnalystChartPriceLine,
  type AnalystChartZone,
  type MultiAssetAllocationAnalystChartModel,
  type SingleSymbolAnalystChartModel,
} from './contract.ts';
import {
  KRX_CHART_COLORS,
  buildStrategyIndicatorSeries,
  buildVolumeLineSeries,
  compactDateToBusinessDay,
  getStrategyTagLabel,
  type IndicatorBarInput,
} from './indicators.ts';
import { generateBusinessDays } from './strategy-scenarios.ts';

/** 다종목 자산배분(`v3`) 저장 일봉 백테스트 실험 타입. */
export type PortfolioExperiment = Extract<
  Experiment,
  { snapshot: { engineVersion: 'daily-portfolio-next-open-v3' } }
>;

/** 주어진 저장 실험이 다종목 자산배분(`v3`) 실험인지 판별하는 타입 가드. */
export function isPortfolioExperiment(exp: Experiment): exp is PortfolioExperiment {
  return exp.snapshot.engineVersion === 'daily-portfolio-next-open-v3';
}

/** 백테스트 거래 라운드트리프(진입→청산 또는 미청산 마감) 복기 요약. */
export interface BacktestRoundTrip {
  index: number;
  buyTradeIndex: number;
  sellTradeIndex: number | null;
  entryBar: number;
  exitBar: number;
  entryTime: string;
  exitTime: string;
  entrySignalTime?: string;
  exitSignalTime?: string;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  entryFee: number;
  exitFee: number;
  buyReason: string;
  sellReason: string;
  holdBars: number;
  returnPct: number;
  grossReturnPct: number;
  netPnlWon: number;
  isOpen: boolean;
}

/** 단일 종목 백테스트 애널리스트 차트 모델 + 거래 복기 연동 메타데이터. */
export interface BacktestSingleChartBundle {
  model: SingleSymbolAnalystChartModel;
  tradeIndexToStep: Record<number, number>;
  stepToTradeIndices: Record<number, number[]>;
  tradeTimes: string[];
  roundTrips: BacktestRoundTrip[];
  diagnosisMetrics: Array<{ label: string; value: string }>;
}

/** 다종목 자산배분 백테스트 애널리스트 차트 모델 + 리밸런싱 복기 연동 메타데이터. */
export interface BacktestPortfolioChartBundle {
  model: MultiAssetAllocationAnalystChartModel;
  rebalanceIndexToStep: Record<number, number>;
  stepToRebalanceIndices: Record<number, number[]>;
  tradeIndexToRebalanceIndex: Record<number, number>;
  rebalanceDates: string[];
}

/** DEMO 합성 봉 백테스트 애널리스트 차트 입력. */
export interface BuildDemoBacktestAnalystChartInput {
  code: string;
  name?: string;
  prices: readonly number[];
  rule: StrategyRule;
  overlay?: ExitOverlay;
  capital: number;
  feeBps: number;
  slippageBps: number;
  result: {
    equity: readonly number[];
    trades: readonly {
      bar: number;
      side: 'buy' | 'sell';
      price: number;
      qty: number;
      fee: number;
      date?: string;
      signalDate?: string;
      reason?: string;
    }[];
    returnPct: number;
    maxDrawdown: number;
    finalEquity: number;
    fees: number;
    slippageCost: number;
    source: string;
    benchmark?: {
      returnPct: number;
      maxDrawdown: number;
      finalEquity: number;
    };
  };
}

const PORTFOLIO_COLORS = [
  KRX_CHART_COLORS.up,
  KRX_CHART_COLORS.teal,
  KRX_CHART_COLORS.indigo,
  KRX_CHART_COLORS.amber,
  KRX_CHART_COLORS.purple,
  KRX_CHART_COLORS.emerald,
] as const;

const STEP_NUMERALS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'] as const;
const MAX_KEY_STEPS = 6;
const MAX_ZONES = 30;
const MAX_CHANDELIER_SEGMENTS = 8;

function stepSymbol(step: number): string {
  return STEP_NUMERALS[step - 1] ?? `${step}.`;
}

function clampText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatPriceWon(value: number): string {
  if (!Number.isFinite(value)) return '미확인';
  if (Math.abs(value) < 1000 && !Number.isInteger(value)) {
    return `${value.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}원`;
  }
  return `${Math.round(value).toLocaleString('ko-KR')}원`;
}

type RoundTripPnlOutcome = 'profit' | 'loss' | 'breakeven';

/**
 * -0 부호 표기와 부동소수점 미세 오차를 정리해 손익 0원 경계를 일관되게 분류한다.
 */
function classifyRoundTripPnl(netPnlWon: number): RoundTripPnlOutcome {
  if (!Number.isFinite(netPnlWon) || Math.abs(netPnlWon) < 1e-6) {
    return 'breakeven';
  }
  return netPnlWon > 0 ? 'profit' : 'loss';
}

/**
 * DEMO 종가 필터링으로 무효 봉이 제거되더라도 원래 bar 인덱스가 밀리지 않게 매핑한다.
 */
function remapDemoTradesToValidBars<T extends { bar: number }>(
  trades: readonly T[],
  originalToValidIndex: readonly number[],
  validCount: number,
): T[] {
  if (validCount <= 0 || trades.length === 0) return [];
  const origLen = originalToValidIndex.length;
  return trades.map(trade => {
    const rawBar = Number.isFinite(trade.bar) ? Math.trunc(trade.bar) : 0;
    let mappedBar = 0;
    if (origLen === 0 || rawBar < 0) {
      mappedBar = 0;
    } else if (rawBar >= origLen) {
      mappedBar = validCount - 1;
    } else if (originalToValidIndex[rawBar]! >= 0) {
      mappedBar = originalToValidIndex[rawBar]!;
    } else {
      let found = -1;
      for (let i = rawBar - 1; i >= 0; i--) {
        if (originalToValidIndex[i]! >= 0) {
          found = originalToValidIndex[i]!;
          break;
        }
      }
      if (found < 0) {
        for (let i = rawBar + 1; i < origLen; i++) {
          if (originalToValidIndex[i]! >= 0) {
            found = originalToValidIndex[i]!;
            break;
          }
        }
      }
      mappedBar = found >= 0 ? found : clampBarIndex(rawBar, validCount);
    }
    return mappedBar === trade.bar ? trade : { ...trade, bar: mappedBar };
  });
}

function formatSignedWon(value: number): string {
  if (!Number.isFinite(value)) return '미확인';
  const rounded = Math.abs(Math.round(value)) === 0 ? 0 : Math.round(value);
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toLocaleString('ko-KR')}원`;
}

function formatSignedPct(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 0.005) return '0.00%';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

function clampBarIndex(bar: number, len: number): number {
  if (len <= 0) return 0;
  return Math.max(0, Math.min(len - 1, Math.trunc(bar)));
}

/**
 * `shared/indicators.ts`의 `atr`와 수학적으로 동치인 O(N) 단일 패스 Wilder ATR 시계열.
 * 1,000봉 이상의 장기 백테스트에서도 샹들리에 추적손절선을 지연 없이 계산한다.
 */
function computeWilderAtrSeries(
  bars: readonly IndicatorBarInput[],
  period: number,
): number[] {
  const n = bars.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (n < period || period <= 0) return out;

  const ranges = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const b = bars[i]!;
    ranges[i] =
      i === 0
        ? b.high - b.low
        : Math.max(b.high, bars[i - 1]!.close) - Math.min(b.low, bars[i - 1]!.close);
  }

  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += ranges[i]!;
  }
  let smooth = sum / period;
  out[period - 1] = smooth;
  const weight = 1 / period;
  for (let i = period; i < n; i++) {
    smooth += weight * (ranges[i]! - smooth);
    out[i] = smooth;
  }
  return out;
}

function buildChandelierSegmentSeries(
  bars: readonly IndicatorBarInput[],
  candles: readonly AnalystChartCandle[],
  roundTrips: readonly BacktestRoundTrip[],
  atrPeriod: number,
  atrMultiplier: number,
): { series: AnalystChartLineSeries[]; latestTrail: number | null } {
  if (bars.length < atrPeriod || roundTrips.length === 0) {
    return { series: [], latestTrail: null };
  }
  const atrSeries = computeWilderAtrSeries(bars, atrPeriod);
  const targetTrips = roundTrips.slice(-MAX_CHANDELIER_SEGMENTS);
  const series: AnalystChartLineSeries[] = [];
  let latestTrail: number | null = null;

  for (const rt of targetTrips) {
    const pts: AnalystChartPoint[] = [];
    let highest = -Infinity;
    let prevTrail = -Infinity;
    const endBar = clampBarIndex(rt.exitBar, bars.length);
    const startBar = clampBarIndex(rt.entryBar, bars.length);
    for (let i = startBar; i <= endBar; i++) {
      highest = Math.max(highest, bars[i]!.high);
      const atrVal = atrSeries[i];
      if (atrVal === undefined || !Number.isFinite(atrVal)) continue;
      const trail = Math.max(prevTrail, highest - atrMultiplier * atrVal);
      prevTrail = trail;
      if (trail > 0 && Number.isFinite(trail)) {
        pts.push({ time: candles[i]!.time, value: trail });
        latestTrail = trail;
      }
    }
    if (pts.length > 0) {
      series.push({
        id: `bt-chandelier-${rt.index + 1}`,
        label:
          targetTrips.length === 1
            ? `샹들리에 추적손절(${atrPeriod}·×${atrMultiplier})`
            : `샹들리에 추적손절 #${rt.index + 1}`,
        pane: 'price',
        color: KRX_CHART_COLORS.indigo,
        lineStyle: 'dotted',
        lineWidth: 2,
        points: pts,
      });
    }
  }

  return { series, latestTrail };
}

function selectKeyRoundTripIndices(roundTrips: readonly BacktestRoundTrip[]): number[] {
  const total = roundTrips.length;
  if (total === 0) return [];
  if (total <= MAX_KEY_STEPS) {
    return roundTrips.map((_, idx) => idx);
  }

  const chosen = new Set<number>([0, total - 1]);

  let bestIdx = 0;
  let worstIdx = 0;
  for (let i = 1; i < total; i++) {
    if (roundTrips[i]!.returnPct > roundTrips[bestIdx]!.returnPct) bestIdx = i;
    if (roundTrips[i]!.returnPct < roundTrips[worstIdx]!.returnPct) worstIdx = i;
  }
  chosen.add(bestIdx);
  chosen.add(worstIdx);

  for (let i = total - 2; i >= 1 && chosen.size < MAX_KEY_STEPS; i--) {
    chosen.add(i);
  }

  return [...chosen].sort((a, b) => a - b);
}

interface SingleBacktestCoreInput {
  code: string;
  name: string;
  sourceMode: 'backtest_experiment' | 'textbook_synthetic';
  isDemo: boolean;
  bars: readonly IndicatorBarInput[];
  rule: StrategyRule;
  overlay?: ExitOverlay;
  trades: readonly {
    bar: number;
    side: 'buy' | 'sell';
    price: number;
    qty: number;
    fee: number;
    date?: string;
    signalDate?: string;
    reason?: string;
  }[];
  returnPct: number;
  maxDrawdown: number;
  benchmarkReturnPct?: number | null;
  capital: number;
  feeBps: number;
  slippageBps: number;
  isLegacyV1: boolean;
}

function buildSingleBacktestCore(input: SingleBacktestCoreInput): BacktestSingleChartBundle {
  const {
    code,
    name,
    sourceMode,
    isDemo,
    bars,
    rule,
    overlay,
    trades,
    returnPct,
    maxDrawdown,
    benchmarkReturnPct,
    feeBps,
    slippageBps,
    isLegacyV1,
  } = input;

  const candles: AnalystChartCandle[] = bars.map(b => ({
    time: compactDateToBusinessDay(b.date),
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
  }));

  const strategyTitle = isLegacyV1 ? '이동평균 교차 (v1)' : STRATEGY_CATALOG[rule.kind].title;
  const defaultBuyReason = isLegacyV1
    ? `단기 SMA(${rule.kind === 'ma_crossover' ? rule.fast : 5})가 장기 SMA(${rule.kind === 'ma_crossover' ? rule.slow : 20}) 상향 돌파`
    : `${strategyTitle} 진입 조건 충족`;
  const defaultSellReason = isLegacyV1
    ? `단기 SMA가 장기 SMA 하향 이탈`
    : `${strategyTitle} 청산 조건 충족`;

  // 1) 지표 시계열 조립 (단일 진실 원천)
  const { priceSeries, oscillatorSeries } =
    bars.length > 0
      ? buildStrategyIndicatorSeries(
          bars,
          [
            {
              family: '일반',
              strategyKey: rule.kind,
              detail: strategyTitle,
              raw: strategyTitle,
            },
          ],
          rule,
        )
      : { priceSeries: [], oscillatorSeries: [] };

  const hasVolume = bars.some(b => b.volume > 0);
  const volumeSeries = bars.length > 0 && hasVolume ? buildVolumeLineSeries(bars, true) : [];

  // 2) 체결 마커 & 라운드트리프 조립
  const tradeTimes: string[] = [];
  const markers: AnalystChartMarker[] = [];
  const roundTrips: BacktestRoundTrip[] = [];
  const tradeToRoundTrip = new Map<number, number>();

  let openEntry: {
    tradeIndex: number;
    barIdx: number;
    time: string;
    signalTime?: string;
    price: number;
    qty: number;
    fee: number;
    reason: string;
  } | null = null;

  for (let idx = 0; idx < trades.length; idx++) {
    const t = trades[idx]!;
    const barIdx = clampBarIndex(t.bar, candles.length);
    const rawDate = t.date ?? bars[barIdx]?.date;
    const time = rawDate ? compactDateToBusinessDay(rawDate) : (candles[barIdx]?.time ?? '2026-01-01');
    const rawSigDate = t.signalDate ?? (barIdx > 0 ? bars[barIdx - 1]?.date : undefined);
    const signalTime = rawSigDate ? compactDateToBusinessDay(rawSigDate) : undefined;
    tradeTimes.push(time);

    if (t.price > 0 && t.qty > 0 && Number.isFinite(t.price) && Number.isFinite(t.qty)) {
      markers.push({
        id: `bt-marker-${idx}-${t.side}`,
        time,
        position: t.side === 'buy' ? 'belowBar' : 'aboveBar',
        shape: t.side === 'buy' ? 'arrowUp' : 'arrowDown',
        color: t.side === 'buy' ? KRX_CHART_COLORS.up : KRX_CHART_COLORS.down,
        text: clampText(`${t.side === 'buy' ? '매수' : '매도'} ${formatPriceWon(t.price)}`, 80),
        side: t.side,
        price: t.price,
        qty: t.qty,
      });
    }

    if (t.side === 'buy') {
      openEntry = {
        tradeIndex: idx,
        barIdx,
        time,
        signalTime,
        price: t.price,
        qty: t.qty,
        fee: t.fee,
        reason: (t.reason ?? '').trim() || defaultBuyReason,
      };
      tradeToRoundTrip.set(idx, roundTrips.length);
    } else if (t.side === 'sell' && openEntry !== null) {
      const rtIdx = roundTrips.length;
      const entryCost = openEntry.price * openEntry.qty + openEntry.fee;
      const exitProceeds = t.price * t.qty - t.fee;
      const netPnlWon = exitProceeds - entryCost;
      const rtReturnPct = entryCost > 0 ? (netPnlWon / entryCost) * 100 : 0;
      const grossReturnPct =
        openEntry.price > 0 ? ((t.price - openEntry.price) / openEntry.price) * 100 : 0;
      roundTrips.push({
        index: rtIdx,
        buyTradeIndex: openEntry.tradeIndex,
        sellTradeIndex: idx,
        entryBar: openEntry.barIdx,
        exitBar: barIdx,
        entryTime: openEntry.time,
        exitTime: time,
        entrySignalTime: openEntry.signalTime,
        exitSignalTime: signalTime,
        entryPrice: openEntry.price,
        exitPrice: t.price,
        qty: openEntry.qty,
        entryFee: openEntry.fee,
        exitFee: t.fee,
        buyReason: openEntry.reason,
        sellReason: (t.reason ?? '').trim() || defaultSellReason,
        holdBars: Math.max(1, barIdx - openEntry.barIdx),
        returnPct: rtReturnPct,
        grossReturnPct,
        netPnlWon,
        isOpen: false,
      });
      tradeToRoundTrip.set(openEntry.tradeIndex, rtIdx);
      tradeToRoundTrip.set(idx, rtIdx);
      openEntry = null;
    }
  }

  // 마지막까지 미청산 보유 중이면 마지막 봉 종가로 마감 평가
  if (openEntry !== null && candles.length > 0) {
    const lastIdx = candles.length - 1;
    const lastCandle = candles[lastIdx]!;
    const rtIdx = roundTrips.length;
    const entryCost = openEntry.price * openEntry.qty + openEntry.fee;
    const markValue = lastCandle.close * openEntry.qty;
    const netPnlWon = markValue - entryCost;
    const rtReturnPct = entryCost > 0 ? (netPnlWon / entryCost) * 100 : 0;
    const grossReturnPct =
      openEntry.price > 0 ? ((lastCandle.close - openEntry.price) / openEntry.price) * 100 : 0;
    roundTrips.push({
      index: rtIdx,
      buyTradeIndex: openEntry.tradeIndex,
      sellTradeIndex: null,
      entryBar: openEntry.barIdx,
      exitBar: lastIdx,
      entryTime: openEntry.time,
      exitTime: lastCandle.time,
      entrySignalTime: openEntry.signalTime,
      entryPrice: openEntry.price,
      exitPrice: lastCandle.close,
      qty: openEntry.qty,
      entryFee: openEntry.fee,
      exitFee: 0,
      buyReason: openEntry.reason,
      sellReason: '기간 종료 시점 미청산 보유 평가 (강제 청산 없음)',
      holdBars: Math.max(0, lastIdx - openEntry.barIdx),
      returnPct: rtReturnPct,
      grossReturnPct,
      netPnlWon,
      isOpen: true,
    });
    tradeToRoundTrip.set(openEntry.tradeIndex, rtIdx);
  }

  // 3) 샹들리에 추적손절 시계열
  const chandelierResult =
    overlay?.chandelier && bars.length > 0
      ? buildChandelierSegmentSeries(
          bars,
          candles,
          roundTrips,
          overlay.chandelier.atrPeriod,
          overlay.chandelier.atrMultiplier,
        )
      : { series: [], latestTrail: null };

  const lineSeries: AnalystChartLineSeries[] = [
    ...priceSeries,
    ...chandelierResult.series,
    ...volumeSeries,
    ...oscillatorSeries,
  ];

  // 4) 대표 라운드트리프 선정 + 말풍선 / 브리핑 / zones / 거래 인덱스 매핑
  const keyRoundTripIndices = selectKeyRoundTripIndices(roundTrips);
  const rtIndexToStep = new Map<number, number>();
  const stepToTradeIndices: Record<number, number[]> = {};
  const callouts: AnalystChartCallout[] = [];
  const briefingSteps: AnalystChartBriefingStep[] = [];
  const costNote = `수수료 ${feeBps}bp · 슬리피지 ${slippageBps}bp`;

  if (roundTrips.length === 0) {
    const lastCandle = candles.at(-1);
    if (lastCandle) {
      callouts.push({
        step: 1,
        id: 'bt-callout-empty',
        time: lastCandle.time,
        price: lastCandle.close,
        shortLabel: '① 체결 없음',
        headline: '실험 구간 내 진입 신호 미발생',
        detail: `${strategyTitle} 조건이 ${candles.length}봉 동안 충족되지 않아 현금 100%로 관망했습니다.`,
        tone: 'watch',
        anchor: 'above',
      });
    }
    briefingSteps.push({
      step: 1,
      title: '체결 거래 없음 · 전 구간 관망',
      summary: clampText(
        `${isDemo ? '합성 종가 ' : '저장 일봉 '}${candles.length}봉 구간에서 ${strategyTitle} 진입 조건이 충족되지 않아 매수·매도 체결이 0건입니다.`,
        600,
      ),
      metricBadge: '0건 체결',
      tone: 'watch',
      targetTime: lastCandle?.time,
      targetPrice: lastCandle?.close,
    });
  } else {
    for (const [kIdx, rtIdx] of keyRoundTripIndices.entries()) {
      const stepNum = kIdx + 1;
      rtIndexToStep.set(rtIdx, stepNum);
      const rt = roundTrips[rtIdx]!;
      const stepTrades = [rt.buyTradeIndex];
      if (rt.sellTradeIndex !== null) stepTrades.push(rt.sellTradeIndex);
      stepToTradeIndices[stepNum] = stepTrades;

      const pnlOutcome = classifyRoundTripPnl(rt.netPnlWon);
      const pctStr = formatSignedPct(rt.returnPct);
      const tone: AnalystChartCallout['tone'] =
        pnlOutcome === 'breakeven'
          ? 'watch'
          : rt.isOpen
            ? pnlOutcome === 'profit'
              ? 'buy'
              : 'caution'
            : pnlOutcome === 'profit'
              ? 'buy'
              : 'sell';

      const anchorTime = rt.isOpen ? rt.entryTime : rt.exitTime;
      const anchorPrice = rt.isOpen ? rt.entryPrice : rt.exitPrice;
      const zoneId = `bt-zone-${rt.index}`;

      callouts.push({
        step: stepNum,
        id: `bt-callout-${stepNum}`,
        time: anchorTime,
        price: Math.max(0.01, anchorPrice),
        shortLabel: clampText(
          `${stepSymbol(stepNum)} ${rt.isOpen ? `보유 중 ${pctStr}` : `매매 #${rt.index + 1} ${pctStr}`}`,
          60,
        ),
        headline: clampText(rt.isOpen ? rt.buyReason : rt.sellReason, 160),
        detail: clampText(
          rt.isOpen
            ? `${rt.entryTime} ${formatPriceWon(rt.entryPrice)}에 "${rt.buyReason}" 사유로 ${rt.qty.toLocaleString('ko-KR')}주 진입해 기간 종료까지 보유 중입니다 (${pctStr}).`
            : `${rt.entryTime} ${formatPriceWon(rt.entryPrice)} 진입(${rt.buyReason}) → ${rt.holdBars}봉 보유 후 ${rt.exitTime} ${formatPriceWon(rt.exitPrice)} 청산(${rt.sellReason}), 순수익 ${pctStr} (${formatSignedWon(rt.netPnlWon)}).`,
          600,
        ),
        tone,
        anchor: rt.isOpen ? 'below' : kIdx % 2 === 0 ? 'above' : 'below',
      });

      const titleText = rt.isOpen
        ? `보유 중 #${rt.index + 1} · ${rt.entryTime} 진입 (${pctStr})`
        : `매매 #${rt.index + 1} · ${rt.entryTime} → ${rt.exitTime} (${rt.holdBars}봉)`;
      const summaryText = rt.isOpen
        ? `${rt.entryTime}에 "${rt.buyReason}" 근거로 ${formatPriceWon(rt.entryPrice)}에 ${rt.qty.toLocaleString('ko-KR')}주 매수해, 마지막 봉 종가 ${formatPriceWon(rt.exitPrice)} 기준 미청산 평가 ${pctStr} (${formatSignedWon(rt.netPnlWon)}) 상태입니다. (${costNote})`
        : `${rt.entryTime} ${formatPriceWon(rt.entryPrice)}에서 "${rt.buyReason}" 근거로 ${rt.qty.toLocaleString('ko-KR')}주 매수해 ${rt.holdBars}봉 보유한 뒤, ${rt.exitTime} ${formatPriceWon(rt.exitPrice)}에서 "${rt.sellReason}" 사유로 청산했습니다. 비용(${costNote}) 반영 순성과 ${pctStr} (${formatSignedWon(rt.netPnlWon)})입니다.`;

      briefingSteps.push({
        step: stepNum,
        title: clampText(titleText, 120),
        summary: clampText(summaryText, 600),
        metricBadge: clampText(`${pctStr} · ${rt.holdBars}봉`, 80),
        tone,
        targetTime: anchorTime,
        targetPrice: Math.max(0.01, anchorPrice),
        zoneId,
      });
    }
  }

  // 선택되지 않은 라운드트리프는 가장 가까운 이전/이후 대표 단계로 매핑
  const tradeIndexToStep: Record<number, number> = {};
  for (let tIdx = 0; tIdx < trades.length; tIdx++) {
    const rtIdx = tradeToRoundTrip.get(tIdx);
    if (rtIdx === undefined) continue;
    let mapped = rtIndexToStep.get(rtIdx);
    if (mapped === undefined && keyRoundTripIndices.length > 0) {
      let bestKeyIdx = keyRoundTripIndices[0]!;
      let bestDist = Math.abs(rtIdx - bestKeyIdx);
      for (const k of keyRoundTripIndices) {
        const d = Math.abs(rtIdx - k);
        if (d < bestDist) {
          bestDist = d;
          bestKeyIdx = k;
        }
      }
      mapped = rtIndexToStep.get(bestKeyIdx);
    }
    if (mapped !== undefined) {
      tradeIndexToStep[tIdx] = mapped;
    }
  }

  // 5) 보유 손익 구간 음영 (`holding_profit` / `holding_loss`) 생성 (최대 30개)
  const zoneTripIndices =
    roundTrips.length <= MAX_ZONES
      ? roundTrips.map((_, i) => i)
      : (() => {
          const picked = new Set<number>(keyRoundTripIndices);
          for (let i = roundTrips.length - 1; i >= 0 && picked.size < MAX_ZONES; i--) {
            picked.add(i);
          }
          return [...picked].sort((a, b) => a - b);
        })();

  const zones: AnalystChartZone[] = [];
  for (const rtIdx of zoneTripIndices) {
    const rt = roundTrips[rtIdx]!;
    const pnlOutcome = classifyRoundTripPnl(rt.netPnlWon);
    const mappedStep = rtIndexToStep.get(rtIdx);
    zones.push({
      id: `bt-zone-${rt.index}`,
      startTime: rt.entryTime,
      endTime: rt.exitTime,
      label: clampText(
        pnlOutcome === 'breakeven'
          ? rt.isOpen
            ? `보유 중 (보합 ${formatSignedPct(rt.returnPct)})`
            : `보유 #${rt.index + 1} (보합 ${formatSignedPct(rt.returnPct)})`
          : rt.isOpen
            ? `보유 중 (${formatSignedPct(rt.returnPct)})`
            : `보유 #${rt.index + 1} (${formatSignedPct(rt.returnPct)})`,
        80,
      ),
      tone:
        pnlOutcome === 'profit'
          ? 'holding_profit'
          : pnlOutcome === 'loss'
            ? 'holding_loss'
            : 'caution',
      ...(mappedStep !== undefined ? { calloutStep: mappedStep } : {}),
    });
  }

  // 6) 수평 기준선 (미청산 평균단가 또는 최신 진입가 + 샹들리에 최종선)
  const priceLines: AnalystChartPriceLine[] = [];
  const lastRoundTrip = roundTrips.at(-1);
  if (lastRoundTrip && lastRoundTrip.entryPrice > 0) {
    priceLines.push({
      id: 'bt-latest-entry',
      price: lastRoundTrip.entryPrice,
      label: lastRoundTrip.isOpen ? '미청산 진입가' : `최근 진입 #${lastRoundTrip.index + 1}`,
      color: KRX_CHART_COLORS.teal,
      lineStyle: lastRoundTrip.isOpen ? 'solid' : 'dashed',
      role: lastRoundTrip.isOpen ? 'avg_cost' : 'entry',
    });
  }
  if (chandelierResult.latestTrail !== null && chandelierResult.latestTrail > 0) {
    priceLines.push({
      id: 'bt-chandelier-latest',
      price: chandelierResult.latestTrail,
      label: '샹들리에 추적손절',
      color: KRX_CHART_COLORS.indigo,
      lineStyle: 'dotted',
      role: 'chandelier_stop',
    });
  }

  // 7) 백테스트 전체 성과 진단 요약
  const closedTrips = roundTrips.filter(rt => !rt.isOpen);
  const wins = closedTrips.filter(rt => classifyRoundTripPnl(rt.netPnlWon) === 'profit').length;
  const winRatePct = closedTrips.length > 0 ? (wins / closedTrips.length) * 100 : null;
  const excessPct =
    benchmarkReturnPct !== undefined && benchmarkReturnPct !== null && Number.isFinite(benchmarkReturnPct)
      ? returnPct - benchmarkReturnPct
      : null;

  const lastStateText =
    roundTrips.length === 0
      ? '관망 (0회 체결)'
      : lastRoundTrip?.isOpen
        ? '보유 중 마감'
        : '청산 완료';

  const stageLabel = isDemo
    ? `합성 검증 · ${lastStateText}`
    : lastRoundTrip?.isOpen
      ? '저장 실험 · 보유 중'
      : closedTrips.length > 0
        ? '저장 실험 · 청산 완료'
        : '저장 실험 · 관망';

  const headlineParts = [
    `${strategyTitle} 총수익 ${formatSignedPct(returnPct)}`,
    ...(excessPct !== null ? [`벤치마크 대비 ${formatSignedPct(excessPct)}p`] : []),
    `MDD -${Math.abs(maxDrawdown).toFixed(2)}%`,
    `체결 ${trades.length}회`,
    ...(winRatePct !== null ? [`승률 ${winRatePct.toFixed(0)}% (${wins}/${closedTrips.length})`] : []),
    lastStateText,
  ];

  const lastClose = candles.at(-1)?.close ?? null;
  const latestAvgEntry = lastRoundTrip?.entryPrice ?? null;
  const lastExit = lastRoundTrip && !lastRoundTrip.isOpen ? lastRoundTrip.exitPrice : null;

  const positionDiagnosis: AnalystChartPositionDiagnosis = {
    stageLabel: clampText(stageLabel, 80),
    headline: clampText(headlineParts.join(' · '), 240),
    currentPrice: lastClose,
    entryTriggerPrice: latestAvgEntry,
    avgEntryPrice: lastRoundTrip?.isOpen ? latestAvgEntry : null,
    stopPrice: null,
    chandelierStopPrice: chandelierResult.latestTrail,
    effectiveStopPrice: chandelierResult.latestTrail,
    takeProfitPrice: lastExit,
    distanceToEntryPct:
      lastClose !== null && latestAvgEntry && latestAvgEntry > 0
        ? ((lastClose - latestAvgEntry) / latestAvgEntry) * 100
        : null,
    distanceToStopPct:
      lastClose !== null && chandelierResult.latestTrail && chandelierResult.latestTrail > 0
        ? ((lastClose - chandelierResult.latestTrail) / chandelierResult.latestTrail) * 100
        : null,
    distanceToTakeProfitPct: null,
    riskRewardRatio: null,
    strategyTags: [
      isDemo ? 'DEMO 합성 (기능 검증)' : '저장 일봉 백테스트',
      getStrategyTagLabel(rule.kind),
      ...(overlay?.chandelier ? ['샹들리에 추적손절'] : []),
      ...(overlay?.volatilityParity ? ['변동성 패리티'] : []),
    ].map(tag => clampText(tag, 80)),
  };

  const diagnosisMetrics = [
    { label: '실험 총수익률', value: formatSignedPct(returnPct) },
    {
      label: '벤치마크 대비',
      value: excessPct !== null ? `${formatSignedPct(excessPct)}p` : '미산출 (v1)',
    },
    { label: '실험 최대 낙폭', value: `-${Math.abs(maxDrawdown).toFixed(2)}%` },
    {
      label: '라운드트리프 승률',
      value:
        winRatePct !== null
          ? `${winRatePct.toFixed(0)}% (${wins}/${closedTrips.length})`
          : roundTrips.some(r => r.isOpen)
            ? '보유 중'
            : '체결 없음',
    },
    { label: '마감 포지션', value: lastStateText },
  ];

  const model: SingleSymbolAnalystChartModel = {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'single_symbol',
    code: clampText(code, 20),
    name: clampText(name, 100),
    timeframe: 'daily',
    sourceMode,
    candles,
    lineSeries,
    markers,
    priceLines,
    zones,
    callouts,
    briefingSteps,
    positionDiagnosis,
  };

  return {
    model,
    tradeIndexToStep,
    stepToTradeIndices,
    tradeTimes,
    roundTrips,
    diagnosisMetrics,
  };
}

/**
 * 단일 종목 저장 일봉 백테스트 실험(`v1` SMA / `v2` 11종 규칙 + 오버레이)을
 * 거래 복기 연동 메타데이터와 함께 `SingleSymbolAnalystChartModel`로 변환한다.
 */
export function buildSingleBacktestAnalystChartWithMeta(input: {
  experiment: SingleExperiment;
  symbolName?: string;
}): BacktestSingleChartBundle {
  const { experiment, symbolName } = input;
  const snap = experiment.snapshot;
  const isV1 = snap.engineVersion === 'daily-ma-next-open-v1';
  const rule: StrategyRule =
    snap.engineVersion === 'daily-rules-next-open-v2'
      ? snap.input.rule
      : {
          kind: 'ma_crossover',
          maType: 'sma',
          fast: snap.input.fast,
          slow: snap.input.slow,
        };
  const overlay: ExitOverlay | undefined =
    snap.engineVersion === 'daily-rules-next-open-v2' ? snap.input.overlay : undefined;
  const benchmarkReturnPct =
    'benchmark' in experiment.result ? experiment.result.benchmark.returnPct : null;

  const bars: IndicatorBarInput[] = snap.bars.map(b => ({
    date: b.date,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
  }));

  return buildSingleBacktestCore({
    code: snap.input.code,
    name: symbolName ?? snap.input.code,
    sourceMode: 'backtest_experiment',
    isDemo: false,
    bars,
    rule,
    overlay,
    trades: experiment.result.trades,
    returnPct: experiment.result.returnPct,
    maxDrawdown: experiment.result.maxDrawdown,
    benchmarkReturnPct,
    capital: snap.input.capital,
    feeBps: snap.input.feeBps,
    slippageBps: snap.input.slippageBps,
    isLegacyV1: isV1,
  });
}

/**
 * 단일 종목 저장 일봉 백테스트 실험(`SingleExperiment`)을 `analyst-chart/v1` 단일 종목 차트 모델로 변환한다.
 */
export function buildSingleBacktestAnalystChart(input: {
  experiment: SingleExperiment;
  symbolName?: string;
}): SingleSymbolAnalystChartModel {
  return buildSingleBacktestAnalystChartWithMeta(input).model;
}

function selectKeyRebalanceIndices(
  weightSteps: MultiAssetAllocationAnalystChartModel['weightSteps'],
): number[] {
  const total = weightSteps.length;
  if (total === 0) return [];
  if (total <= MAX_KEY_STEPS) {
    return weightSteps.map((_, idx) => idx);
  }

  const chosen = new Set<number>([0]);
  for (let i = 1; i < total - 1 && chosen.size < MAX_KEY_STEPS - 1; i++) {
    const prev = weightSteps[i - 1]!;
    const cur = weightSteps[i]!;
    const prevMap = new Map(prev.weights.map(w => [w.code, w.weight]));
    const changed = cur.weights.some(w => Math.abs(w.weight - (prevMap.get(w.code) ?? 0)) >= 0.05);
    if (changed) {
      chosen.add(i);
    }
  }
  chosen.add(total - 1);

  for (let i = total - 2; i >= 1 && chosen.size < MAX_KEY_STEPS; i--) {
    chosen.add(i);
  }
  return [...chosen].sort((a, b) => a - b);
}

/**
 * 다종목 자산배분 백테스트(`daily-portfolio-next-open-v3`) 실험을
 * 저장된 `rebalances` 목표 비중과 100% 일치하는 `MultiAssetAllocationAnalystChartModel`로 변환한다.
 */
export function buildPortfolioBacktestAnalystChartWithMeta(input: {
  experiment: PortfolioExperiment;
  assetNames?: Readonly<Record<string, string>>;
}): BacktestPortfolioChartBundle {
  const { experiment, assetNames = {} } = input;
  const { snapshot, result } = experiment;
  const rule: PortfolioRule = snapshot.input.rule;
  const catalogTitle = PORTFOLIO_CATALOG[rule.kind].title;

  const legByCode = new Map(snapshot.legs.map(leg => [leg.code, leg]));
  const orderedCodes = portfolioCodes(rule).filter(c => legByCode.has(c));
  const baseBars = orderedCodes.length > 0 ? (legByCode.get(orderedCodes[0]!)?.bars ?? []) : [];
  const dates = baseBars.map(b => compactDateToBusinessDay(b.date));

  const multiLegSeries = orderedCodes.map((code, idx) => {
    const legBars = legByCode.get(code)?.bars ?? [];
    const baseClose = legBars[0]?.close ?? 1;
    const isSafe = code === rule.safeAsset;
    return {
      code: clampText(code, 20),
      name: clampText(assetNames[code] ?? (isSafe ? `${code} (안전자산)` : code), 100),
      color: isSafe ? KRX_CHART_COLORS.down : PORTFOLIO_COLORS[idx % PORTFOLIO_COLORS.length]!,
      normalizedValues: legBars.map((b, bIdx) => ({
        time: dates[bIdx] ?? compactDateToBusinessDay(b.date),
        value: Number(((b.close / baseClose) * 100).toFixed(2)),
      })),
    };
  });

  // 저장된 experiment.result.rebalances를 재계산 없이 1:1 변환
  const weightSteps: MultiAssetAllocationAnalystChartModel['weightSteps'] = result.rebalances.map(
    reb => {
      const weights: Array<{ code: string; name: string; weight: number }> = [];
      let sum = 0;
      for (const t of reb.targets) {
        const w = Math.max(0, Math.min(1, Number(t.weight)));
        sum += w;
        weights.push({
          code: clampText(t.code, 20),
          name: clampText(assetNames[t.code] ?? t.code, 100),
          weight: w,
        });
      }
      const cashWeight = Math.max(0, 1 - sum);
      if (cashWeight > 0.001) {
        weights.push({
          code: 'CASH',
          name: '현금 대피',
          weight: Math.min(1, Number(cashWeight.toFixed(4))),
        });
      }
      return {
        date: compactDateToBusinessDay(reb.date),
        signalDate: compactDateToBusinessDay(reb.signalDate),
        reason: clampText(reb.reason, 240),
        weights,
      };
    },
  );

  const rebalanceDates = weightSteps.map(ws => ws.date);
  const keyIndices = selectKeyRebalanceIndices(weightSteps);
  const keyStepMap = new Map<number, number>();
  const stepToRebalanceIndices: Record<number, number[]> = {};
  const callouts: AnalystChartCallout[] = [];
  const briefingSteps: AnalystChartBriefingStep[] = [];

  if (weightSteps.length === 0) {
    const lastDate = dates.at(-1);
    briefingSteps.push({
      step: 1,
      title: '리밸런싱 판정 내역 없음',
      summary: clampText(
        `${catalogTitle} 실험 구간(${dates.length}봉) 내 리밸런싱 판정이 발생하지 않았습니다.`,
        600,
      ),
      metricBadge: `${dates.length}봉`,
      tone: 'watch',
      targetTime: lastDate,
      targetPrice: multiLegSeries[0]?.normalizedValues.at(-1)?.value,
    });
  } else {
    for (const [kIdx, wsIdx] of keyIndices.entries()) {
      const stepNum = kIdx + 1;
      keyStepMap.set(wsIdx, stepNum);
      stepToRebalanceIndices[stepNum] = [wsIdx];

      const ws = weightSteps[wsIdx]!;
      const prevWs = wsIdx > 0 ? weightSteps[wsIdx - 1]! : null;
      const topAlloc = [...ws.weights].sort((a, b) => b.weight - a.weight)[0];
      const prevTopAlloc = prevWs ? [...prevWs.weights].sort((a, b) => b.weight - a.weight)[0] : null;
      const isSafeTop = topAlloc?.code === rule.safeAsset || topAlloc?.code === 'CASH';
      const tone: AnalystChartCallout['tone'] = isSafeTop ? 'defense' : 'buy';

      const legForTop = multiLegSeries.find(l => l.code === topAlloc?.code) ?? multiLegSeries[0];
      const pointVal = legForTop?.normalizedValues.find(p => p.time === ws.date)?.value ?? 100;

      const allocText = ws.weights
        .filter(w => w.weight >= 0.005)
        .map(w => `${w.name} ${(w.weight * 100).toFixed(0)}%`)
        .join(' · ');

      const rawRebDate = result.rebalances[wsIdx]!.date;
      const tradesOnDate = result.trades.filter(t => t.date === rawRebDate);
      const safeWeightNow = ws.weights
        .filter(w => w.code === rule.safeAsset || w.code === 'CASH')
        .reduce((s, w) => s + w.weight, 0);
      const prevSafeWeight = prevWs
        ? prevWs.weights
            .filter(w => w.code === rule.safeAsset || w.code === 'CASH')
            .reduce((s, w) => s + w.weight, 0)
        : 0;

      let shiftNote = '';
      if (!prevWs) {
        shiftNote = '첫 리밸런싱 기준 비중을 설정했습니다.';
      } else if (safeWeightNow - prevSafeWeight >= 0.05) {
        shiftNote = `직전 대비 방어(안전자산·현금) 비중을 ${(prevSafeWeight * 100).toFixed(0)}% → ${(safeWeightNow * 100).toFixed(0)}%로 높였습니다.`;
      } else if (prevTopAlloc && topAlloc && prevTopAlloc.code !== topAlloc.code) {
        shiftNote = `선도 자산을 ${prevTopAlloc.name}에서 ${topAlloc.name}으로 교체했습니다.`;
      } else {
        shiftNote = '기존 선도 자산 구성을 유지하며 목표 수량을 재조정했습니다.';
      }

      const tradeNote =
        tradesOnDate.length > 0
          ? ` 당일 체결 ${tradesOnDate.length}건.`
          : ' 목표 비중과 동일해 추가 매매 없이 유지했습니다.';

      callouts.push({
        step: stepNum,
        id: `bt-pf-callout-${stepNum}`,
        time: ws.date,
        price: Math.max(0.01, pointVal),
        shortLabel: clampText(
          `${stepSymbol(stepNum)} ${isSafeTop ? '안전자산 방어' : topAlloc?.name ?? '비중 전환'}`,
          60,
        ),
        headline: clampText(ws.reason, 160),
        detail: clampText(`${ws.date} 리밸런싱: ${shiftNote} (${allocText})`, 600),
        tone,
        anchor: kIdx % 2 === 0 ? 'above' : 'below',
      });

      briefingSteps.push({
        step: stepNum,
        title: clampText(`리밸런싱 #${wsIdx + 1} (${ws.date}) · ${ws.reason}`, 120),
        summary: clampText(
          `${shiftNote} 목표 비중: ${allocText}.${tradeNote}`,
          600,
        ),
        metricBadge: clampText(
          topAlloc ? `${topAlloc.code} ${(topAlloc.weight * 100).toFixed(0)}%` : `${ws.date}`,
          80,
        ),
        tone,
        targetTime: ws.date,
        targetPrice: Math.max(0.01, pointVal),
      });
    }
  }

  // 모든 리밸런싱 행을 가장 가까운 대표 단계에 매핑
  const rebalanceIndexToStep: Record<number, number> = {};
  let lastKeyStep = keyStepMap.get(keyIndices[0] ?? 0) ?? 1;
  for (let i = 0; i < weightSteps.length; i++) {
    const exact = keyStepMap.get(i);
    if (exact !== undefined) {
      lastKeyStep = exact;
    }
    rebalanceIndexToStep[i] = lastKeyStep;
  }

  // 거래 행을 리밸런싱 시점 인덱스에 매핑
  const tradeIndexToRebalanceIndex: Record<number, number> = {};
  for (let tIdx = 0; tIdx < result.trades.length; tIdx++) {
    const trade = result.trades[tIdx]!;
    const tDate = trade.date ? compactDateToBusinessDay(trade.date) : undefined;
    let rIdx = tDate ? rebalanceDates.indexOf(tDate) : -1;
    if (rIdx < 0 && tDate) {
      for (let i = rebalanceDates.length - 1; i >= 0; i--) {
        if (rebalanceDates[i]! <= tDate) {
          rIdx = i;
          break;
        }
      }
    }
    if (rIdx >= 0) {
      tradeIndexToRebalanceIndex[tIdx] = rIdx;
    }
  }

  const excessPct = result.returnPct - result.benchmark.returnPct;
  const titleText = `${catalogTitle} 백테스트 (${formatSignedPct(result.returnPct)} · 벤치마크 대비 ${formatSignedPct(excessPct)}p)`;

  const model: MultiAssetAllocationAnalystChartModel = {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'multi_asset_allocation',
    sourceMode: 'backtest_experiment',
    title: clampText(titleText, 160),
    dates,
    multiLegSeries,
    weightSteps,
    callouts,
    briefingSteps,
  };

  return {
    model,
    rebalanceIndexToStep,
    stepToRebalanceIndices,
    tradeIndexToRebalanceIndex,
    rebalanceDates,
  };
}

/**
 * 다종목 자산배분 백테스트(`PortfolioExperiment`)를 `analyst-chart/v1` 다종목 차트 모델로 변환한다.
 */
export function buildPortfolioBacktestAnalystChart(input: {
  experiment: PortfolioExperiment;
  assetNames?: Readonly<Record<string, string>>;
}): MultiAssetAllocationAnalystChartModel {
  return buildPortfolioBacktestAnalystChartWithMeta(input).model;
}

/**
 * DEMO 합성 종가 시계열 백테스트 결과를 거래 복기 메타와 함께 `SingleSymbolAnalystChartModel`로 변환한다.
 */
export function buildDemoBacktestAnalystChartWithMeta(
  input: BuildDemoBacktestAnalystChartInput,
): BacktestSingleChartBundle {
  const validPrices: number[] = [];
  const originalToValidIndex = new Array<number>(input.prices.length).fill(-1);
  for (let i = 0; i < input.prices.length; i++) {
    const price = input.prices[i]!;
    if (Number.isFinite(price) && price > 0) {
      originalToValidIndex[i] = validPrices.length;
      validPrices.push(price);
    }
  }
  const dates = generateBusinessDays(Math.max(1, validPrices.length), '20261209');
  const bars: IndicatorBarInput[] = validPrices.map((close, idx) => ({
    date: dates[idx]!,
    open: close,
    high: close,
    low: close,
    close,
    volume: 0,
  }));
  const mappedTrades = remapDemoTradesToValidBars(
    input.result.trades,
    originalToValidIndex,
    validPrices.length,
  );

  const isLegacyV1 =
    input.rule.kind === 'ma_crossover' &&
    input.rule.maType === 'sma' &&
    !input.rule.regimePeriod &&
    !input.rule.minRelativeVolume &&
    !input.overlay?.chandelier &&
    !input.overlay?.volatilityParity;

  return buildSingleBacktestCore({
    code: input.code,
    name: `${input.name ?? input.code} (DEMO 합성)`,
    sourceMode: 'backtest_experiment',
    isDemo: true,
    bars,
    rule: input.rule,
    overlay: input.overlay,
    trades: mappedTrades,
    returnPct: input.result.returnPct,
    maxDrawdown: input.result.maxDrawdown,
    benchmarkReturnPct: input.result.benchmark?.returnPct ?? null,
    capital: input.capital,
    feeBps: input.feeBps,
    slippageBps: input.slippageBps,
    isLegacyV1,
  });
}

/**
 * DEMO 합성 종가 시계열 백테스트 결과를 `analyst-chart/v1` 단일 종목 차트 모델로 변환한다.
 */
export function buildDemoBacktestAnalystChart(
  input: BuildDemoBacktestAnalystChartInput,
): SingleSymbolAnalystChartModel {
  return buildDemoBacktestAnalystChartWithMeta(input).model;
}
