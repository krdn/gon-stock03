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
} from '../indicators.ts';
import { PORTFOLIO_CATALOG } from '../portfolio-rules.ts';
import {
  ibsSeries,
  tsMomentumSeries,
  zscoreSeries,
} from '../quant/indicators.ts';
import type { P1SignalSpec } from '../quant/types.ts';
import {
  STRATEGY_CATALOG,
  evaluateTtmSqueezePoint,
  type StrategyRule,
} from '../strategy-rules.ts';
import type { AnalystChartLineSeries, AnalystChartPoint } from './contract.ts';

/** 순수 지표 계산용 일봉 입력 형태. */
export interface IndicatorBarInput {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** `SignalBook` 사유 문자열에서 파싱된 개별 전략 태그. */
export interface ParsedSignalReason {
  family: '추세' | '수축' | '회귀' | '돌파' | '스튜디오' | '일반';
  strategyKey: string;
  detail: string;
  raw: string;
}

/** 차트 색상 상수 (한국 주식 관례: 상승/매수 빨강 `#dc2626` · 하락/매도 파랑 `#2563eb`). */
export const KRX_CHART_COLORS = {
  up: '#dc2626',
  upFill: 'rgba(220, 38, 38, 0.24)',
  down: '#2563eb',
  downFill: 'rgba(37, 99, 235, 0.24)',
  neutral: '#475569',
  teal: '#0d7a65',
  amber: '#d97706',
  purple: '#7c3aed',
  slate: '#64748b',
  indigo: '#4f46e5',
  emerald: '#059669',
} as const;

const STRATEGY_KEY_LABELS: Record<string, string> = {
  ma_crossover: STRATEGY_CATALOG.ma_crossover.title,
  macd_momentum: STRATEGY_CATALOG.macd_momentum.title,
  adx_dmi_trend: STRATEGY_CATALOG.adx_dmi_trend.title,
  bollinger_squeeze: STRATEGY_CATALOG.bollinger_squeeze.title,
  ttm_squeeze: STRATEGY_CATALOG.ttm_squeeze.title,
  bollinger_percent_b: STRATEGY_CATALOG.bollinger_percent_b.title,
  rsi2_pullback: STRATEGY_CATALOG.rsi2_pullback.title,
  low_volume_pullback: STRATEGY_CATALOG.low_volume_pullback.title,
  disparity_reversion: STRATEGY_CATALOG.disparity_reversion.title,
  donchian_breakout: STRATEGY_CATALOG.donchian_breakout.title,
  volatility_breakout: STRATEGY_CATALOG.volatility_breakout.title,
  ts_momentum: 'P1 시계열 모멘텀',
  zscore_reversion: 'P1 Z-Score 회귀',
  ibs_reversion: 'P1 IBS 단기 반전',
  ensemble: '다중 알파 앙상블',
  dual_momentum: PORTFOLIO_CATALOG.dual_momentum.title,
  faber_gtaa: PORTFOLIO_CATALOG.faber_gtaa.title,
  krx_sector_rs: PORTFOLIO_CATALOG.krx_sector_rs.title,
  clenow_momentum: PORTFOLIO_CATALOG.clenow_momentum.title,
  price_regime: PORTFOLIO_CATALOG.price_regime.title,
  morning_20d: '20일 신고가 돌파',
  general: '기본 추세 관측',
};

/** 전략 키를 사용자 친화적 한국어 전략명으로 변환한다. */
export function getStrategyTagLabel(strategyKey: string): string {
  return STRATEGY_KEY_LABELS[strategyKey] ?? strategyKey;
}

/**
 * `YYYYMMDD` 또는 `YYYY-MM-DD` 날짜 문자열을 `lightweight-charts` 일봉 비즈니스데이 형식(`YYYY-MM-DD`)으로 정규화한다.
 */
export function compactDateToBusinessDay(date: string): string {
  const trimmed = date.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  return trimmed;
}

/**
 * `YYYY-MM-DD` 또는 `YYYYMMDD` 날짜 문자열을 `YYYYMMDD` 형식으로 변환한다.
 */
export function businessDayToCompact(date: string): string {
  const trimmed = date.trim();
  if (/^\d{8}$/.test(trimmed)) return trimmed;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed.replaceAll('-', '');
  return trimmed;
}

/**
 * `SignalBook` 후보의 `reasons` 문자열 배열에서 적용된 전략 계열과 규칙 키를 결정론적으로 추출한다.
 * 예: `"[돌파:donchian_breakout] 직전 채널 상단 돌파"` → `{ family: '돌파', strategyKey: 'donchian_breakout', ... }`
 */
export function parseSignalBookReasons(reasons: readonly string[]): ParsedSignalReason[] {
  const parsed: ParsedSignalReason[] = [];
  const tagPattern = /^\[(추세|수축|회귀|돌파|스튜디오):([a-z0-9_]+)\]\s*(.*)$/;

  for (const raw of reasons) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const match = trimmed.match(tagPattern);
    if (match) {
      parsed.push({
        family: match[1] as ParsedSignalReason['family'],
        strategyKey: match[2]!,
        detail: (match[3] ?? '').trim() || trimmed,
        raw: trimmed,
      });
      continue;
    }

    let inferredKey = 'general';
    let inferredFamily: ParsedSignalReason['family'] = '일반';
    if (/20일\s*돌파|신고가/.test(trimmed)) {
      inferredKey = 'morning_20d';
      inferredFamily = '돌파';
    } else if (/돈키안|donchian/i.test(trimmed)) {
      inferredKey = 'donchian_breakout';
      inferredFamily = '돌파';
    } else if (/볼린저\s*스퀴즈/i.test(trimmed)) {
      inferredKey = 'bollinger_squeeze';
      inferredFamily = '수축';
    } else if (/TTM/i.test(trimmed)) {
      inferredKey = 'ttm_squeeze';
      inferredFamily = '수축';
    } else if (/%B/i.test(trimmed)) {
      inferredKey = 'bollinger_percent_b';
      inferredFamily = '회귀';
    } else if (/RSI/i.test(trimmed)) {
      inferredKey = 'rsi2_pullback';
      inferredFamily = '회귀';
    } else if (/MACD/i.test(trimmed)) {
      inferredKey = 'macd_momentum';
      inferredFamily = '추세';
    } else if (/ADX|DMI/i.test(trimmed)) {
      inferredKey = 'adx_dmi_trend';
      inferredFamily = '추세';
    } else if (/이격도/.test(trimmed)) {
      inferredKey = 'disparity_reversion';
      inferredFamily = '회귀';
    } else if (/눌림목/.test(trimmed)) {
      inferredKey = 'low_volume_pullback';
      inferredFamily = '돌파';
    } else if (/이동평균|단기선|장기선/.test(trimmed)) {
      inferredKey = 'ma_crossover';
      inferredFamily = '추세';
    }

    parsed.push({
      family: inferredFamily,
      strategyKey: inferredKey,
      detail: trimmed,
      raw: trimmed,
    });
  }
  return parsed;
}

/** 시계열 이동평균(`sma` 또는 `ema`) 포인트를 `shared/indicators.ts`와 동일 수식으로 생성한다. */
export function computeMovingAveragePoints(
  bars: readonly IndicatorBarInput[],
  period: number,
  maType: 'sma' | 'ema' = 'sma',
): AnalystChartPoint[] {
  const closes = bars.map(b => b.close);
  const points: AnalystChartPoint[] = [];
  for (let i = period - 1; i < bars.length; i++) {
    const slice = closes.slice(0, i + 1);
    const val = maType === 'ema' ? ema(slice, period) : sma(slice, period);
    if (Number.isFinite(val)) {
      points.push({ time: compactDateToBusinessDay(bars[i]!.date), value: val });
    }
  }
  return points;
}

/** 시계열 볼린저 밴드(중심선·상단·하단·%B·밴드폭)를 `shared/indicators.ts`와 동일 수식으로 생성한다. */
export function computeBollingerSeries(
  bars: readonly IndicatorBarInput[],
  period: number,
  stdDevMultiplier: number,
): {
  mid: AnalystChartPoint[];
  upper: AnalystChartPoint[];
  lower: AnalystChartPoint[];
  percentB: AnalystChartPoint[];
  bandwidth: AnalystChartPoint[];
} {
  const closes = bars.map(b => b.close);
  const mid: AnalystChartPoint[] = [];
  const upper: AnalystChartPoint[] = [];
  const lower: AnalystChartPoint[] = [];
  const percentB: AnalystChartPoint[] = [];
  const bandwidth: AnalystChartPoint[] = [];

  for (let i = period - 1; i < bars.length; i++) {
    const slice = closes.slice(0, i + 1);
    const band = bollinger(slice, period, stdDevMultiplier);
    if (!Number.isFinite(band.mid) || !Number.isFinite(band.upper) || !Number.isFinite(band.lower)) {
      continue;
    }
    const time = compactDateToBusinessDay(bars[i]!.date);
    mid.push({ time, value: band.mid });
    upper.push({ time, value: band.upper });
    lower.push({ time, value: band.lower });
    const pb =
      band.upper === band.lower
        ? 0.5
        : (bars[i]!.close - band.lower) / (band.upper - band.lower);
    percentB.push({ time, value: pb });
    if (band.mid !== 0) {
      bandwidth.push({ time, value: ((band.upper - band.lower) / band.mid) * 100 });
    }
  }
  return { mid, upper, lower, percentB, bandwidth };
}

/**
 * 돈키안 돌파 채널(진입 상단·청산 하단)을 `shared/strategy-rules.ts`와 동일하게
 * 직전 봉(`bars.slice(0, i)`) 기준 `rollingHighest`·`rollingLowest`로 산출한다.
 */
export function computeDonchianSeries(
  bars: readonly IndicatorBarInput[],
  entryLookback: number,
  exitLookback: number,
): { upper: AnalystChartPoint[]; lower: AnalystChartPoint[] } {
  const upper: AnalystChartPoint[] = [];
  const lower: AnalystChartPoint[] = [];

  for (let i = 1; i < bars.length; i++) {
    const prior = bars.slice(0, i);
    const time = compactDateToBusinessDay(bars[i]!.date);
    if (prior.length >= entryLookback) {
      const highVal = rollingHighest(
        prior.slice(-entryLookback).map(b => b.high),
        entryLookback,
      );
      if (Number.isFinite(highVal)) upper.push({ time, value: highVal });
    }
    if (prior.length >= exitLookback) {
      const lowVal = rollingLowest(
        prior.slice(-exitLookback).map(b => b.low),
        exitLookback,
      );
      if (Number.isFinite(lowVal)) lower.push({ time, value: lowVal });
    }
  }
  return { upper, lower };
}

/** RSI 시계열을 `shared/indicators.ts`와 동일 수식으로 산출한다. */
export function computeRsiSeries(
  bars: readonly IndicatorBarInput[],
  period: number,
): AnalystChartPoint[] {
  const closes = bars.map(b => b.close);
  const points: AnalystChartPoint[] = [];
  for (let i = period; i < bars.length; i++) {
    const val = rsi(closes.slice(0, i + 1), period);
    if (Number.isFinite(val)) {
      points.push({ time: compactDateToBusinessDay(bars[i]!.date), value: val });
    }
  }
  return points;
}

/** MACD(선·시그널·히스토그램) 시계열을 `shared/indicators.ts`와 동일 수식으로 산출한다. */
export function computeMacdSeries(
  bars: readonly IndicatorBarInput[],
  fastPeriod: number,
  slowPeriod: number,
  signalPeriod: number,
): {
  macdLine: AnalystChartPoint[];
  signalLine: AnalystChartPoint[];
  histogram: AnalystChartPoint[];
} {
  const closes = bars.map(b => b.close);
  const macdLine: AnalystChartPoint[] = [];
  const signalLine: AnalystChartPoint[] = [];
  const histogram: AnalystChartPoint[] = [];

  for (let i = slowPeriod + signalPeriod; i < bars.length; i++) {
    const slice = closes.slice(0, i + 1);
    const res = macd(slice, fastPeriod, slowPeriod, signalPeriod);
    if (!Number.isFinite(res.value) || !Number.isFinite(res.hist)) continue;
    const time = compactDateToBusinessDay(bars[i]!.date);
    const sigVal = res.value - res.hist;
    macdLine.push({ time, value: res.value });
    signalLine.push({ time, value: sigVal });
    histogram.push({
      time,
      value: res.hist,
      color: res.hist >= 0 ? KRX_CHART_COLORS.upFill : KRX_CHART_COLORS.downFill,
    });
  }
  return { macdLine, signalLine, histogram };
}

/** ADX/DMI(+DI, -DI, ADX) 시계열을 `shared/indicators.ts`와 동일 수식으로 산출한다. */
export function computeDmiSeries(
  bars: readonly IndicatorBarInput[],
  diPeriod: number,
): {
  plusDI: AnalystChartPoint[];
  minusDI: AnalystChartPoint[];
  adx: AnalystChartPoint[];
} {
  const hlc = bars.map(b => ({ high: b.high, low: b.low, close: b.close }));
  const plusDI: AnalystChartPoint[] = [];
  const minusDI: AnalystChartPoint[] = [];
  const adx: AnalystChartPoint[] = [];

  for (let i = Math.max(2 * diPeriod - 1, 1); i < bars.length; i++) {
    const res = dmi(hlc.slice(0, i + 1), diPeriod);
    if (!Number.isFinite(res.adx) || !Number.isFinite(res.plusDI) || !Number.isFinite(res.minusDI)) {
      continue;
    }
    const time = compactDateToBusinessDay(bars[i]!.date);
    plusDI.push({ time, value: res.plusDI });
    minusDI.push({ time, value: res.minusDI });
    adx.push({ time, value: res.adx });
  }
  return { plusDI, minusDI, adx };
}

/** TTM 스퀴즈(켈트너 채널 + 모멘텀 히스토그램 + 스퀴즈 활성 인덱스)를 `shared/strategy-rules.ts` 단일 수식으로 산출한다. */
export function computeTtmSqueezeSeries(
  bars: readonly IndicatorBarInput[],
  period: number,
  bbMult: number,
  kcMult: number,
): {
  kcUpper: AnalystChartPoint[];
  kcLower: AnalystChartPoint[];
  momentum: AnalystChartPoint[];
  squeezeActiveTimes: string[];
} {
  const closes = bars.map(b => b.close);
  const hlc = bars.map(b => ({ high: b.high, low: b.low, close: b.close }));
  const kcUpper: AnalystChartPoint[] = [];
  const kcLower: AnalystChartPoint[] = [];
  const momentum: AnalystChartPoint[] = [];
  const squeezeActiveTimes: string[] = [];

  for (let i = period - 1; i < bars.length; i++) {
    const pt = evaluateTtmSqueezePoint(closes, hlc, i + 1, period, bbMult, kcMult);
    if (
      !Number.isFinite(pt.kcUpper) ||
      !Number.isFinite(pt.kcLower) ||
      !Number.isFinite(pt.momentum)
    ) {
      continue;
    }
    const time = compactDateToBusinessDay(bars[i]!.date);
    kcUpper.push({ time, value: pt.kcUpper });
    kcLower.push({ time, value: pt.kcLower });
    momentum.push({
      time,
      value: pt.momentum,
      color: pt.momentum >= 0 ? KRX_CHART_COLORS.upFill : KRX_CHART_COLORS.downFill,
    });
    if (pt.squeezeOn) {
      squeezeActiveTimes.push(time);
    }
  }
  return { kcUpper, kcLower, momentum, squeezeActiveTimes };
}

/** 이격도(%) 시계열을 산출한다 (`100 * close / sma`). */
export function computeDisparitySeries(
  bars: readonly IndicatorBarInput[],
  maPeriod: number,
): AnalystChartPoint[] {
  const closes = bars.map(b => b.close);
  const points: AnalystChartPoint[] = [];
  for (let i = maPeriod - 1; i < bars.length; i++) {
    const mean = sma(closes.slice(0, i + 1), maPeriod);
    if (Number.isFinite(mean) && mean > 0) {
      points.push({
        time: compactDateToBusinessDay(bars[i]!.date),
        value: (100 * bars[i]!.close) / mean,
      });
    }
  }
  return points;
}

/** 거래량 히스토그램 및 20일 평균 거래량 시계열을 생성한다. */
export function buildVolumeLineSeries(
  bars: readonly IndicatorBarInput[],
  includeAvg20 = true,
): AnalystChartLineSeries[] {
  const volPoints: AnalystChartPoint[] = bars.map(b => ({
    time: compactDateToBusinessDay(b.date),
    value: b.volume,
    color: b.close >= b.open ? KRX_CHART_COLORS.upFill : KRX_CHART_COLORS.downFill,
  }));

  const out: AnalystChartLineSeries[] = [
    {
      id: 'volume-histogram',
      label: '거래량',
      pane: 'volume',
      kind: 'histogram',
      color: KRX_CHART_COLORS.slate,
      points: volPoints,
    },
  ];

  if (includeAvg20 && bars.length >= 21) {
    const avgPoints: AnalystChartPoint[] = [];
    for (let i = 20; i < bars.length; i++) {
      const prev20Vols = bars.slice(i - 20, i).map(b => b.volume);
      const avg = averageVolume(prev20Vols, 20);
      if (Number.isFinite(avg)) {
        avgPoints.push({ time: compactDateToBusinessDay(bars[i]!.date), value: avg });
      }
    }
    if (avgPoints.length > 0) {
      out.push({
        id: 'volume-avg20',
        label: '20일 평균 거래량',
        pane: 'volume',
        kind: 'line',
        lineStyle: 'dashed',
        lineWidth: 1,
        color: KRX_CHART_COLORS.amber,
        points: avgPoints,
      });
    }
  }

  return out;
}

/** P1 시계열 모멘텀(%) 포인트를 `shared/quant/indicators.ts` 단일 수식으로 산출한다. */
export function computeTsMomentumPoints(
  bars: readonly IndicatorBarInput[],
  lookbackDays: number,
  skipDays = 0,
): AnalystChartPoint[] {
  const closes = bars.map(b => b.close);
  const raw = tsMomentumSeries(closes, lookbackDays, skipDays);
  const points: AnalystChartPoint[] = [];
  for (let i = 0; i < bars.length; i++) {
    const val = raw[i];
    if (val !== undefined && Number.isFinite(val)) {
      const pct = val * 100;
      points.push({
        time: compactDateToBusinessDay(bars[i]!.date),
        value: pct,
        color: pct >= 0 ? KRX_CHART_COLORS.upFill : KRX_CHART_COLORS.downFill,
      });
    }
  }
  return points;
}

/** P1 Z-score 평균회귀 포인트를 `shared/quant/indicators.ts` 단일 수식으로 산출한다. */
export function computeZscorePoints(
  bars: readonly IndicatorBarInput[],
  lookback: number,
): AnalystChartPoint[] {
  const closes = bars.map(b => b.close);
  const raw = zscoreSeries(closes, lookback);
  const points: AnalystChartPoint[] = [];
  for (let i = 0; i < bars.length; i++) {
    const val = raw[i];
    if (val !== undefined && Number.isFinite(val)) {
      points.push({ time: compactDateToBusinessDay(bars[i]!.date), value: val });
    }
  }
  return points;
}

/** P1 IBS 내부 봉 강도 포인트를 `shared/quant/indicators.ts` 단일 수식으로 산출한다. */
export function computeIbsPoints(bars: readonly IndicatorBarInput[]): AnalystChartPoint[] {
  const raw = ibsSeries(bars);
  const points: AnalystChartPoint[] = [];
  for (let i = 0; i < bars.length; i++) {
    const val = raw[i];
    if (val !== undefined && Number.isFinite(val)) {
      points.push({ time: compactDateToBusinessDay(bars[i]!.date), value: val });
    }
  }
  return points;
}

/** 윌리엄스 변동성 돌파 목표가(`open + k * prevRange`) 시계열을 산출한다. */
export function computeVolatilityBreakoutTargets(
  bars: readonly IndicatorBarInput[],
  rule: Extract<StrategyRule, { kind: 'volatility_breakout' }>,
): AnalystChartPoint[] {
  const points: AnalystChartPoint[] = [];
  const startIdx = Math.max(1, rule.noiseLookback, rule.trendMaPeriod);
  for (let i = startIdx; i < bars.length; i++) {
    const prev = bars[i - 1]!;
    const range = prev.high - prev.low;
    if (range <= 0) continue;
    const k = rule.useAdaptiveNoise
      ? sma(
          bars.slice(i - rule.noiseLookback, i).map(b => {
            const w = b.high - b.low;
            return w > 0 ? 1 - Math.abs(b.open - b.close) / w : 0.5;
          }),
          rule.noiseLookback,
        )
      : rule.k;
    if (!Number.isFinite(k)) continue;
    points.push({
      time: compactDateToBusinessDay(bars[i]!.date),
      value: bars[i]!.open + k * range,
    });
  }
  return points;
}

function resolveRulePreset<K extends StrategyRule['kind']>(
  kind: K,
  explicitRule: StrategyRule | P1SignalSpec | undefined,
  fallbackPreset: StrategyRule,
): Extract<StrategyRule, { kind: K }> {
  const candidate = explicitRule?.kind === kind ? explicitRule : fallbackPreset;
  return candidate as Extract<StrategyRule, { kind: K }>;
}

/**
 * 파싱된 `SignalBook` 전략 키 목록과 일봉 시계열로부터
 * 가격 오버레이 시계열 및 단일 대표 오실레이터 시계열을 결정론적으로 생성한다.
 */
export function buildStrategyIndicatorSeries(
  bars: readonly IndicatorBarInput[],
  parsedReasons: readonly ParsedSignalReason[],
  explicitRule?: StrategyRule | P1SignalSpec,
): {
  priceSeries: AnalystChartLineSeries[];
  oscillatorSeries: AnalystChartLineSeries[];
  squeezeActiveTimes: string[];
  activeKeys: string[];
} {
  const keys = new Set<string>(parsedReasons.map(r => r.strategyKey));
  if (explicitRule) keys.add(explicitRule.kind);

  const priceSeries: AnalystChartLineSeries[] = [];
  const seenPriceIds = new Set<string>();
  const addPriceSeries = (series: AnalystChartLineSeries) => {
    if (series.points.length === 0 || seenPriceIds.has(series.id)) return;
    seenPriceIds.add(series.id);
    priceSeries.push(series);
  };

  let squeezeActiveTimes: string[] = [];

  if (keys.has('donchian_breakout')) {
    const rule = resolveRulePreset(
      'donchian_breakout',
      explicitRule,
      STRATEGY_CATALOG.donchian_breakout.presets.basic,
    );
    const ch = computeDonchianSeries(bars, rule.entryLookback, rule.exitLookback);
    addPriceSeries({
      id: `donchian-upper-${rule.entryLookback}`,
      label: `돈키안 상단(${rule.entryLookback}일)`,
      pane: 'price',
      color: KRX_CHART_COLORS.teal,
      lineStyle: 'dashed',
      lineWidth: 2,
      points: ch.upper,
    });
    addPriceSeries({
      id: `donchian-lower-${rule.exitLookback}`,
      label: `돈키안 하단(${rule.exitLookback}일)`,
      pane: 'price',
      color: KRX_CHART_COLORS.slate,
      lineStyle: 'dotted',
      lineWidth: 1,
      points: ch.lower,
    });
  }

  if (keys.has('morning_20d')) {
    const ch = computeDonchianSeries(bars, 20, 5);
    addPriceSeries({
      id: 'morning-20d-high',
      label: '20일 돌파 기준선',
      pane: 'price',
      color: KRX_CHART_COLORS.up,
      lineStyle: 'dashed',
      lineWidth: 2,
      points: ch.upper,
    });
    addPriceSeries({
      id: 'morning-5d-low',
      label: '직전 5일 저점',
      pane: 'price',
      color: KRX_CHART_COLORS.down,
      lineStyle: 'dotted',
      lineWidth: 1,
      points: ch.lower,
    });
  }

  if (keys.has('bollinger_squeeze') || keys.has('bollinger_percent_b')) {
    const bbPeriod =
      explicitRule?.kind === 'bollinger_percent_b'
        ? explicitRule.bbPeriod
        : explicitRule?.kind === 'bollinger_squeeze'
          ? explicitRule.period
          : STRATEGY_CATALOG.bollinger_squeeze.presets.basic.period;
    const bbMult =
      explicitRule?.kind === 'bollinger_percent_b'
        ? explicitRule.bbStdDev
        : explicitRule?.kind === 'bollinger_squeeze'
          ? explicitRule.stdDevMultiplier
          : STRATEGY_CATALOG.bollinger_squeeze.presets.basic.stdDevMultiplier;
    const bb = computeBollingerSeries(bars, bbPeriod, bbMult);
    addPriceSeries({
      id: `bb-upper-${bbPeriod}`,
      label: `볼린저 상단(${bbPeriod})`,
      pane: 'price',
      color: KRX_CHART_COLORS.purple,
      lineStyle: 'dashed',
      lineWidth: 1,
      points: bb.upper,
    });
    addPriceSeries({
      id: `bb-mid-${bbPeriod}`,
      label: `볼린저 중심선(${bbPeriod})`,
      pane: 'price',
      color: KRX_CHART_COLORS.amber,
      lineStyle: 'solid',
      lineWidth: 1,
      points: bb.mid,
    });
    addPriceSeries({
      id: `bb-lower-${bbPeriod}`,
      label: `볼린저 하단(${bbPeriod})`,
      pane: 'price',
      color: KRX_CHART_COLORS.indigo,
      lineStyle: 'dashed',
      lineWidth: 1,
      points: bb.lower,
    });
  }

  if (keys.has('ttm_squeeze')) {
    const ttmRule =
      explicitRule?.kind === 'ttm_squeeze'
        ? explicitRule
        : STRATEGY_CATALOG.ttm_squeeze.presets.basic;
    const ttm = computeTtmSqueezeSeries(bars, ttmRule.period, ttmRule.bbMult, ttmRule.kcMult);
    squeezeActiveTimes = ttm.squeezeActiveTimes;
    addPriceSeries({
      id: `ttm-kc-upper-${ttmRule.period}`,
      label: `켈트너 상단(${ttmRule.period})`,
      pane: 'price',
      color: KRX_CHART_COLORS.teal,
      lineStyle: 'dotted',
      lineWidth: 1,
      points: ttm.kcUpper,
    });
    addPriceSeries({
      id: `ttm-kc-lower-${ttmRule.period}`,
      label: `켈트너 하단(${ttmRule.period})`,
      pane: 'price',
      color: KRX_CHART_COLORS.teal,
      lineStyle: 'dotted',
      lineWidth: 1,
      points: ttm.kcLower,
    });
  }

  if (keys.has('ma_crossover')) {
    const maRule =
      explicitRule?.kind === 'ma_crossover'
        ? explicitRule
        : STRATEGY_CATALOG.ma_crossover.presets.basic;
    const maType = maRule.kind === 'ma_crossover' ? maRule.maType : 'sma';
    const fast = maRule.kind === 'ma_crossover' ? maRule.fast : 5;
    const slow = maRule.kind === 'ma_crossover' ? maRule.slow : 20;
    addPriceSeries({
      id: `${maType}-${fast}`,
      label: `${maType.toUpperCase()} ${fast}`,
      pane: 'price',
      color: KRX_CHART_COLORS.amber,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, fast, maType),
    });
    addPriceSeries({
      id: `${maType}-${slow}`,
      label: `${maType.toUpperCase()} ${slow}`,
      pane: 'price',
      color: KRX_CHART_COLORS.teal,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, slow, maType),
    });
  }

  if (keys.has('low_volume_pullback')) {
    const lvpRule =
      explicitRule?.kind === 'low_volume_pullback'
        ? explicitRule
        : STRATEGY_CATALOG.low_volume_pullback.presets.basic;
    addPriceSeries({
      id: `sma-${lvpRule.trendFastMa}`,
      label: `SMA ${lvpRule.trendFastMa}`,
      pane: 'price',
      color: KRX_CHART_COLORS.amber,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, lvpRule.trendFastMa, 'sma'),
    });
    addPriceSeries({
      id: `sma-${lvpRule.trendSlowMa}`,
      label: `SMA ${lvpRule.trendSlowMa}`,
      pane: 'price',
      color: KRX_CHART_COLORS.indigo,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, lvpRule.trendSlowMa, 'sma'),
    });
  }

  if (keys.has('rsi2_pullback')) {
    const rsiRule = resolveRulePreset(
      'rsi2_pullback',
      explicitRule,
      bars.length >= 200
        ? STRATEGY_CATALOG.rsi2_pullback.presets.basic
        : STRATEGY_CATALOG.rsi2_pullback.presets.aggressive,
    );
    addPriceSeries({
      id: `sma-${rsiRule.exitShortMa}`,
      label: `SMA ${rsiRule.exitShortMa}`,
      pane: 'price',
      color: KRX_CHART_COLORS.amber,
      lineWidth: 1,
      points: computeMovingAveragePoints(bars, rsiRule.exitShortMa, 'sma'),
    });
    addPriceSeries({
      id: `sma-${rsiRule.longTrendMa}`,
      label: `추세 SMA ${rsiRule.longTrendMa}`,
      pane: 'price',
      color: KRX_CHART_COLORS.emerald,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, rsiRule.longTrendMa, 'sma'),
    });
  }

  if (keys.has('disparity_reversion')) {
    const dispRule =
      explicitRule?.kind === 'disparity_reversion'
        ? explicitRule
        : STRATEGY_CATALOG.disparity_reversion.presets.basic;
    addPriceSeries({
      id: `sma-${dispRule.maPeriod}`,
      label: `기준 SMA ${dispRule.maPeriod}`,
      pane: 'price',
      color: KRX_CHART_COLORS.amber,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, dispRule.maPeriod, 'sma'),
    });
  }

  if (keys.has('volatility_breakout')) {
    const vbRule = resolveRulePreset(
      'volatility_breakout',
      explicitRule,
      STRATEGY_CATALOG.volatility_breakout.presets.basic,
    );
    addPriceSeries({
      id: `vb-trend-sma-${vbRule.trendMaPeriod}`,
      label: `추세 SMA ${vbRule.trendMaPeriod}`,
      pane: 'price',
      color: KRX_CHART_COLORS.teal,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, vbRule.trendMaPeriod, 'sma'),
    });
    addPriceSeries({
      id: 'vb-target',
      label: vbRule.useAdaptiveNoise ? '변동성 돌파 목표가(적응)' : `돌파 목표가(k=${vbRule.k})`,
      pane: 'price',
      color: KRX_CHART_COLORS.amber,
      lineStyle: 'dashed',
      lineWidth: 1,
      points: computeVolatilityBreakoutTargets(bars, vbRule),
    });
  }

  if (keys.has('zscore_reversion') && explicitRule?.kind === 'zscore_reversion') {
    addPriceSeries({
      id: `zscore-trend-sma-${explicitRule.trendMaPeriod}`,
      label: `추세 SMA ${explicitRule.trendMaPeriod}`,
      pane: 'price',
      color: KRX_CHART_COLORS.emerald,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, explicitRule.trendMaPeriod, 'sma'),
    });
    addPriceSeries({
      id: `zscore-mean-${explicitRule.lookback}`,
      label: `평균선 SMA ${explicitRule.lookback}`,
      pane: 'price',
      color: KRX_CHART_COLORS.amber,
      lineStyle: 'dashed',
      lineWidth: 1,
      points: computeMovingAveragePoints(bars, explicitRule.lookback, 'sma'),
    });
  }

  if (keys.has('ibs_reversion') && explicitRule?.kind === 'ibs_reversion') {
    addPriceSeries({
      id: `ibs-trend-sma-${explicitRule.trendMaPeriod}`,
      label: `추세 SMA ${explicitRule.trendMaPeriod}`,
      pane: 'price',
      color: KRX_CHART_COLORS.emerald,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, explicitRule.trendMaPeriod, 'sma'),
    });
  }

  if (keys.has('ma_crossover') && explicitRule?.kind === 'ma_crossover' && explicitRule.regimePeriod) {
    addPriceSeries({
      id: `${explicitRule.maType}-regime-${explicitRule.regimePeriod}`,
      label: `장기 추세선(${explicitRule.regimePeriod})`,
      pane: 'price',
      color: KRX_CHART_COLORS.indigo,
      lineStyle: 'dashed',
      lineWidth: 1,
      points: computeMovingAveragePoints(bars, explicitRule.regimePeriod, explicitRule.maType),
    });
  }

  // 활성 전략에 가격 오버레이가 없으면 기본 SMA 5 / 20 추세선 제공
  if (priceSeries.length === 0) {
    addPriceSeries({
      id: 'sma-5',
      label: 'SMA 5',
      pane: 'price',
      color: KRX_CHART_COLORS.amber,
      lineWidth: 1,
      points: computeMovingAveragePoints(bars, 5, 'sma'),
    });
    addPriceSeries({
      id: 'sma-20',
      label: 'SMA 20',
      pane: 'price',
      color: KRX_CHART_COLORS.teal,
      lineWidth: 2,
      points: computeMovingAveragePoints(bars, 20, 'sma'),
    });
  }

  // 보조지표 패널(oscillator)은 Y축 스케일 혼선을 막기 위해 우선순위가 가장 높은 대표 1종 선택
  const oscillatorSeries: AnalystChartLineSeries[] = [];
  if (keys.has('macd_momentum')) {
    const rule =
      explicitRule?.kind === 'macd_momentum'
        ? explicitRule
        : STRATEGY_CATALOG.macd_momentum.presets.basic;
    const m = computeMacdSeries(bars, rule.fastPeriod, rule.slowPeriod, rule.signalPeriod);
    if (m.histogram.length > 0) {
      oscillatorSeries.push(
        {
          id: 'macd-hist',
          label: 'MACD 히스토그램',
          pane: 'oscillator',
          kind: 'histogram',
          color: KRX_CHART_COLORS.slate,
          points: m.histogram,
        },
        {
          id: 'macd-line',
          label: 'MACD',
          pane: 'oscillator',
          color: KRX_CHART_COLORS.up,
          lineWidth: 2,
          points: m.macdLine,
        },
        {
          id: 'macd-signal',
          label: 'Signal',
          pane: 'oscillator',
          color: KRX_CHART_COLORS.down,
          lineStyle: 'dashed',
          lineWidth: 1,
          points: m.signalLine,
        },
      );
    }
  } else if (keys.has('adx_dmi_trend')) {
    const rule =
      explicitRule?.kind === 'adx_dmi_trend'
        ? explicitRule
        : STRATEGY_CATALOG.adx_dmi_trend.presets.basic;
    const d = computeDmiSeries(bars, rule.diPeriod);
    if (d.adx.length > 0) {
      oscillatorSeries.push(
        {
          id: 'dmi-plus',
          label: '+DI',
          pane: 'oscillator',
          color: KRX_CHART_COLORS.up,
          lineWidth: 2,
          points: d.plusDI,
        },
        {
          id: 'dmi-minus',
          label: '-DI',
          pane: 'oscillator',
          color: KRX_CHART_COLORS.down,
          lineWidth: 2,
          points: d.minusDI,
        },
        {
          id: 'dmi-adx',
          label: `ADX(${rule.diPeriod})`,
          pane: 'oscillator',
          color: KRX_CHART_COLORS.teal,
          lineWidth: 2,
          points: d.adx,
        },
      );
    }
  } else if (keys.has('ttm_squeeze')) {
    const rule =
      explicitRule?.kind === 'ttm_squeeze'
        ? explicitRule
        : STRATEGY_CATALOG.ttm_squeeze.presets.basic;
    const ttm = computeTtmSqueezeSeries(bars, rule.period, rule.bbMult, rule.kcMult);
    if (ttm.momentum.length > 0) {
      oscillatorSeries.push({
        id: 'ttm-momentum',
        label: 'TTM 모멘텀',
        pane: 'oscillator',
        kind: 'histogram',
        color: KRX_CHART_COLORS.teal,
        points: ttm.momentum,
      });
    }
  } else if (keys.has('rsi2_pullback')) {
    const rule = resolveRulePreset(
      'rsi2_pullback',
      explicitRule,
      bars.length >= 200
        ? STRATEGY_CATALOG.rsi2_pullback.presets.basic
        : STRATEGY_CATALOG.rsi2_pullback.presets.aggressive,
    );
    const pts = computeRsiSeries(bars, rule.rsiPeriod);
    if (pts.length > 0) {
      oscillatorSeries.push({
        id: `rsi-${rule.rsiPeriod}`,
        label: `RSI(${rule.rsiPeriod})`,
        pane: 'oscillator',
        color: KRX_CHART_COLORS.purple,
        lineWidth: 2,
        points: pts,
      });
    }
  } else if (keys.has('bollinger_percent_b')) {
    const rule =
      explicitRule?.kind === 'bollinger_percent_b'
        ? explicitRule
        : STRATEGY_CATALOG.bollinger_percent_b.presets.basic;
    const pts = computeRsiSeries(bars, rule.rsiPeriod);
    if (pts.length > 0) {
      oscillatorSeries.push({
        id: `rsi-${rule.rsiPeriod}`,
        label: `RSI(${rule.rsiPeriod})`,
        pane: 'oscillator',
        color: KRX_CHART_COLORS.purple,
        lineWidth: 2,
        points: pts,
      });
    }
  } else if (keys.has('bollinger_squeeze')) {
    const rule =
      explicitRule?.kind === 'bollinger_squeeze'
        ? explicitRule
        : STRATEGY_CATALOG.bollinger_squeeze.presets.basic;
    const bb = computeBollingerSeries(bars, rule.period, rule.stdDevMultiplier);
    if (bb.bandwidth.length > 0) {
      oscillatorSeries.push({
        id: 'bb-bandwidth',
        label: '볼린저 밴드폭(%)',
        pane: 'oscillator',
        color: KRX_CHART_COLORS.purple,
        lineWidth: 2,
        points: bb.bandwidth,
      });
    }
  } else if (keys.has('disparity_reversion')) {
    const rule =
      explicitRule?.kind === 'disparity_reversion'
        ? explicitRule
        : STRATEGY_CATALOG.disparity_reversion.presets.basic;
    const pts = computeDisparitySeries(bars, rule.maPeriod);
    if (pts.length > 0) {
      oscillatorSeries.push({
        id: `disparity-${rule.maPeriod}`,
        label: `이격도(${rule.maPeriod}일, %)`,
        pane: 'oscillator',
        color: KRX_CHART_COLORS.indigo,
        lineWidth: 2,
        points: pts,
      });
    }
  } else if (keys.has('ts_momentum') && explicitRule?.kind === 'ts_momentum') {
    const pts = computeTsMomentumPoints(bars, explicitRule.lookbackDays, explicitRule.skipDays);
    if (pts.length > 0) {
      oscillatorSeries.push({
        id: `ts-mom-${explicitRule.lookbackDays}`,
        label: `시계열 모멘텀(${explicitRule.lookbackDays}일, %)`,
        pane: 'oscillator',
        kind: 'histogram',
        color: KRX_CHART_COLORS.teal,
        points: pts,
      });
    }
  } else if (keys.has('zscore_reversion') && explicitRule?.kind === 'zscore_reversion') {
    const pts = computeZscorePoints(bars, explicitRule.lookback);
    if (pts.length > 0) {
      oscillatorSeries.push({
        id: `zscore-${explicitRule.lookback}`,
        label: `Z-score(${explicitRule.lookback}일)`,
        pane: 'oscillator',
        color: KRX_CHART_COLORS.purple,
        lineWidth: 2,
        points: pts,
      });
    }
  } else if (keys.has('ibs_reversion')) {
    const pts = computeIbsPoints(bars);
    if (pts.length > 0) {
      oscillatorSeries.push({
        id: 'ibs-ratio',
        label: 'IBS (봉내 종가위치)',
        pane: 'oscillator',
        color: KRX_CHART_COLORS.indigo,
        lineWidth: 2,
        points: pts,
      });
    }
  }

  return {
    priceSeries,
    oscillatorSeries,
    squeezeActiveTimes,
    activeKeys: [...keys],
  };
}
