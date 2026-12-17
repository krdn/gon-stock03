/**
 * O(n) 증분·사전계산 순수 기술 지표 15종 모듈.
 * 기존 shared/indicators.ts와 동일한 시드·평활·분산 규격을 따르며
 * 외부 의존성 없이 모든 지표를 전체 시계열 배열로 한 번에 산출한다.
 */
import type { HlcBar } from './types.ts';

/**
 * 단순 이동평균(SMA) 시계열을 O(n)으로 계산한다.
 * 유효 표본이 period 미만인 구간은 NaN을 반환한다.
 */
export function smaSeries(values: readonly number[], period: number): number[] {
  const n = values.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (period < 1 || !Number.isInteger(period) || n < period) return out;

  let sum = 0;
  let nanCount = 0;
  for (let i = 0; i < n; i++) {
    const enter = values[i];
    if (Number.isFinite(enter)) sum += enter;
    else nanCount += 1;

    if (i >= period) {
      const leave = values[i - period];
      if (Number.isFinite(leave)) sum -= leave;
      else nanCount -= 1;
    }

    if (i >= period - 1 && nanCount === 0) {
      out[i] = sum / period;
    }
  }
  return out;
}

/**
 * 내부 공통 지수/와일더 평활 시계열 계산기.
 * 최초 period개 유효 구간의 단순평균으로 시드하여 shared/indicators.ts와 정합성을 맞춘다.
 */
function smoothSeries(values: readonly number[], period: number, weight: number): number[] {
  const n = values.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (period < 1 || !Number.isInteger(period) || n < period) return out;

  let seedSum = 0;
  for (let i = 0; i < period; i++) {
    if (!Number.isFinite(values[i])) return out;
    seedSum += values[i];
  }
  let current = seedSum / period;
  out[period - 1] = current;

  for (let i = period; i < n; i++) {
    const v = values[i];
    if (!Number.isFinite(v) || !Number.isFinite(current)) {
      current = Number.NaN;
      out[i] = Number.NaN;
      continue;
    }
    current += weight * (v - current);
    out[i] = current;
  }
  return out;
}

/**
 * 지수 이동평균(EMA) 시계열을 O(n)으로 계산한다.
 * shared/indicators.ts의 ema(v, n) 시드 규칙(초기 period SMA)과 일치한다.
 */
export function emaSeries(values: readonly number[], period: number): number[] {
  return smoothSeries(values, period, 2 / (period + 1));
}

/**
 * 와일더 평활(Wilder's Smoothing) 시계열을 O(n)으로 계산한다.
 */
export function wilderSeries(values: readonly number[], period: number): number[] {
  return smoothSeries(values, period, 1 / period);
}

/**
 * 상대강도지수(RSI) 시계열을 O(n)으로 계산한다.
 * 첫 유효 인덱스는 period(총 period+1개 종가 시점)이며 shared/indicators.ts의 rsi()와 일치한다.
 */
export function rsiSeries(closes: readonly number[], period: number): number[] {
  const n = closes.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (period < 1 || !Number.isInteger(period) || n <= period) return out;

  const gains = new Array<number>(n - 1);
  const losses = new Array<number>(n - 1);
  for (let i = 1; i < n; i++) {
    const prev = closes[i - 1];
    const curr = closes[i];
    const diff = curr - prev;
    if (!Number.isFinite(prev) || !Number.isFinite(curr) || !Number.isFinite(diff)) {
      gains[i - 1] = Number.NaN;
      losses[i - 1] = Number.NaN;
      continue;
    }
    gains[i - 1] = diff > 0 ? diff : 0;
    losses[i - 1] = diff < 0 ? -diff : 0;
  }

  const avgGain = wilderSeries(gains, period);
  const avgLoss = wilderSeries(losses, period);

  for (let i = period; i < n; i++) {
    const g = avgGain[i - 1];
    const l = avgLoss[i - 1];
    if (!Number.isFinite(g) || !Number.isFinite(l)) continue;
    out[i] = l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l);
  }
  return out;
}

/**
 * 평균 진폭(ATR) 시계열을 O(n)으로 계산한다.
 * shared/indicators.ts의 atr()과 동일한 진폭 정의 및 와일더 평활을 사용한다.
 */
export function atrSeries(bars: readonly HlcBar[], period: number): number[] {
  const n = bars.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (period < 1 || !Number.isInteger(period) || n < period) return out;

  const tr = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const bar = bars[i];
    if (i === 0) {
      tr[i] = bar.high - bar.low;
    } else {
      const prevClose = bars[i - 1].close;
      tr[i] = Math.max(bar.high, prevClose) - Math.min(bar.low, prevClose);
    }
  }
  return wilderSeries(tr, period);
}

/** 볼린저 밴드 시계열 출력. */
export interface BollingerSeriesResult {
  mid: number[];
  upper: number[];
  lower: number[];
  width: number[];
  percentB: number[];
}

/**
 * 볼린저 밴드 시계열을 O(n)으로 계산한다.
 * shared/indicators.ts의 bollinger()과 동일한 모분산(/ period)을 사용하며
 * 수치 안정성을 위해 기준점 이동(shifted sum of squares)을 적용한다.
 */
export function bollingerSeries(
  closes: readonly number[],
  period: number,
  multiplier: number,
): BollingerSeriesResult {
  const n = closes.length;
  const mid = new Array<number>(n).fill(Number.NaN);
  const upper = new Array<number>(n).fill(Number.NaN);
  const lower = new Array<number>(n).fill(Number.NaN);
  const width = new Array<number>(n).fill(Number.NaN);
  const percentB = new Array<number>(n).fill(Number.NaN);
  if (period < 1 || !Number.isInteger(period) || n < period) {
    return { mid, upper, lower, width, percentB };
  }

  let anchor = Number.isFinite(closes[0]) ? closes[0] : 0;
  let sum = 0;
  let sumSq = 0;
  let nanCount = 0;

  for (let i = 0; i < n; i++) {
    const enter = closes[i];
    if (Number.isFinite(enter)) {
      const d = enter - anchor;
      sum += d;
      sumSq += d * d;
    } else {
      nanCount += 1;
    }

    if (i >= period) {
      const leave = closes[i - period];
      if (Number.isFinite(leave)) {
        const d = leave - anchor;
        sum -= d;
        sumSq -= d * d;
      } else {
        nanCount -= 1;
      }
    }

    if (i >= period - 1 && nanCount === 0) {
      const meanShift = sum / period;
      const m = anchor + meanShift;
      const variance = Math.max(0, sumSq / period - meanShift * meanShift);
      const band = multiplier * Math.sqrt(variance);
      const u = m + band;
      const l = m - band;
      mid[i] = m;
      upper[i] = u;
      lower[i] = l;
      width[i] = m !== 0 ? (u - l) / m : Number.NaN;
      percentB[i] = u === l ? 0.5 : (closes[i] - l) / (u - l);

      // 기준점이 현재 가격에서 크게 벗어나면 주기적으로 재중심화해 배정밀도 유지
      if (i % 256 === 0 && Math.abs(meanShift) > Math.max(1, Math.abs(anchor) * 0.25)) {
        anchor = m;
        sum = 0;
        sumSq = 0;
        for (let k = i - period + 1; k <= i; k++) {
          const d = closes[k] - anchor;
          sum += d;
          sumSq += d * d;
        }
      }
    }
  }

  return { mid, upper, lower, width, percentB };
}

/** 돈키안 채널 시계열 출력. */
export interface DonchianSeriesResult {
  highestHigh: number[];
  lowestLow: number[];
  mid: number[];
}

/**
 * 단조 덱(Monotonic Deque)을 이용해 돈키안 채널(최고가·최저가·중심선)을 O(n)으로 계산한다.
 */
export function donchianSeries(bars: readonly HlcBar[], period: number): DonchianSeriesResult {
  const n = bars.length;
  const highestHigh = new Array<number>(n).fill(Number.NaN);
  const lowestLow = new Array<number>(n).fill(Number.NaN);
  const mid = new Array<number>(n).fill(Number.NaN);
  if (period < 1 || !Number.isInteger(period) || n < period) {
    return { highestHigh, lowestLow, mid };
  }

  const maxDeque: number[] = [];
  let maxHead = 0;
  const minDeque: number[] = [];
  let minHead = 0;

  for (let i = 0; i < n; i++) {
    const h = bars[i].high;
    const l = bars[i].low;

    while (maxDeque.length > maxHead && bars[maxDeque[maxDeque.length - 1]].high <= h) {
      maxDeque.pop();
    }
    maxDeque.push(i);
    if (maxDeque[maxHead] <= i - period) maxHead += 1;

    while (minDeque.length > minHead && bars[minDeque[minDeque.length - 1]].low >= l) {
      minDeque.pop();
    }
    minDeque.push(i);
    if (minDeque[minHead] <= i - period) minHead += 1;

    if (i >= period - 1) {
      const hh = bars[maxDeque[maxHead]].high;
      const ll = bars[minDeque[minHead]].low;
      highestHigh[i] = hh;
      lowestLow[i] = ll;
      mid[i] = (hh + ll) / 2;
    }
  }

  return { highestHigh, lowestLow, mid };
}

/** MACD 시계열 출력. */
export interface MacdSeriesResult {
  line: number[];
  signal: number[];
  hist: number[];
}

/**
 * MACD 선·시그널 선·히스토그램 시계열을 O(n)으로 계산한다.
 * shared/indicators.ts의 macd()와 동일하게 slow 시점에서 두 EMA를 정렬해 시그널 EMA를 계산한다.
 */
export function macdSeries(
  closes: readonly number[],
  fast: number,
  slow: number,
  signalPeriod: number,
): MacdSeriesResult {
  const n = closes.length;
  const line = new Array<number>(n).fill(Number.NaN);
  const signal = new Array<number>(n).fill(Number.NaN);
  const hist = new Array<number>(n).fill(Number.NaN);
  if (fast < 1 || slow <= fast || signalPeriod < 1 || n < slow) {
    return { line, signal, hist };
  }

  const emaFast = emaSeries(closes, fast);
  const emaSlow = emaSeries(closes, slow);

  const validLine: number[] = [];
  for (let i = slow - 1; i < n; i++) {
    const val = emaFast[i] - emaSlow[i];
    line[i] = val;
    validLine.push(val);
  }

  const sigValid = emaSeries(validLine, signalPeriod);
  for (let k = 0; k < validLine.length; k++) {
    const idx = slow - 1 + k;
    const s = sigValid[k];
    if (Number.isFinite(s)) {
      signal[idx] = s;
      hist[idx] = validLine[k] - s;
    }
  }

  return { line, signal, hist };
}

/** ADX/DMI 시계열 출력. */
export interface AdxDmiSeriesResult {
  plusDI: number[];
  minusDI: number[];
  dx: number[];
  adx: number[];
}

/**
 * ADX 및 +DI/-DI 시계열을 O(n)으로 계산한다.
 * shared/indicators.ts의 dmi() 평활 감쇠식과 정확히 일치한다.
 */
export function adxDmiSeries(bars: readonly HlcBar[], period: number): AdxDmiSeriesResult {
  const n = bars.length;
  const plusDI = new Array<number>(n).fill(Number.NaN);
  const minusDI = new Array<number>(n).fill(Number.NaN);
  const dx = new Array<number>(n).fill(Number.NaN);
  const adx = new Array<number>(n).fill(Number.NaN);
  if (period < 1 || !Number.isInteger(period) || n < period) {
    return { plusDI, minusDI, dx, adx };
  }

  let tr = 0;
  let positive = 0;
  let negative = 0;
  const dxValid: number[] = [];

  for (let i = 0; i < n; i++) {
    const bar = bars[i];
    const prev = i > 0 ? bars[i - 1] : undefined;
    const up = prev ? bar.high - prev.high : 0;
    const down = prev ? prev.low - bar.low : 0;
    const range = prev
      ? Math.max(bar.high, prev.close) - Math.min(bar.low, prev.close)
      : bar.high - bar.low;
    const decay = i < period ? 1 : 1 - 1 / period;
    tr = tr * decay + range;
    positive = positive * decay + (up > 0 && up > down ? up : 0);
    negative = negative * decay + (down > 0 && down > up ? down : 0);

    if (i < period - 1) continue;
    const pdi = tr ? (100 * positive) / tr : 0;
    const mdi = tr ? (100 * negative) / tr : 0;
    const dxVal = pdi + mdi ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
    plusDI[i] = pdi;
    minusDI[i] = mdi;
    dx[i] = dxVal;
    dxValid.push(dxVal);
  }

  const adxValid = wilderSeries(dxValid, period);
  for (let k = 0; k < adxValid.length; k++) {
    adx[period - 1 + k] = adxValid[k];
  }

  return { plusDI, minusDI, dx, adx };
}

/** 켈트너 채널 시계열 출력. */
export interface KeltnerSeriesResult {
  mid: number[];
  upper: number[];
  lower: number[];
  atr: number[];
}

/**
 * 켈트너 채널(EMA 중심선 ± atrMult × ATR) 시계열을 O(n)으로 계산한다.
 */
export function keltnerSeries(
  bars: readonly HlcBar[],
  period: number,
  atrMult: number,
): KeltnerSeriesResult {
  const n = bars.length;
  const closes = bars.map((b) => b.close);
  const mid = emaSeries(closes, period);
  const atr = atrSeries(bars, period);
  const upper = new Array<number>(n).fill(Number.NaN);
  const lower = new Array<number>(n).fill(Number.NaN);

  for (let i = 0; i < n; i++) {
    if (Number.isFinite(mid[i]) && Number.isFinite(atr[i])) {
      const width = atrMult * atr[i];
      upper[i] = mid[i] + width;
      lower[i] = mid[i] - width;
    }
  }
  return { mid, upper, lower, atr };
}

/**
 * 롤링 Z-score 시계열을 O(n)으로 계산한다.
 * 표본 표준편차(period - 1 분모) 기준이며 표준편차가 0이면 0을 반환한다.
 */
export function zscoreSeries(values: readonly number[], period: number): number[] {
  const n = values.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (period < 2 || !Number.isInteger(period) || n < period) return out;

  const bb = bollingerSeries(values, period, 1);
  const bessel = Math.sqrt(period / (period - 1));
  for (let i = period - 1; i < n; i++) {
    const m = bb.mid[i];
    const popStd = bb.upper[i] - m;
    if (!Number.isFinite(m) || !Number.isFinite(popStd)) continue;
    const sampleStd = popStd * bessel;
    out[i] = sampleStd <= 1e-12 ? 0 : (values[i] - m) / sampleStd;
  }
  return out;
}

/**
 * 내부 봉 강도(Internal Bar Strength, IBS = (C - L) / (H - L)) 시계열을 O(n)으로 계산한다.
 * 고가와 저가가 같으면 중립값 0.5를 반환한다.
 */
export function ibsSeries(bars: readonly HlcBar[]): number[] {
  const n = bars.length;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const { high, low, close } = bars[i];
    const range = high - low;
    if (!Number.isFinite(range) || range <= 0) {
      out[i] = 0.5;
    } else {
      const raw = (close - low) / range;
      out[i] = Math.min(1, Math.max(0, raw));
    }
  }
  return out;
}

/**
 * 롤링 실현 변동성 시계열을 O(n)으로 계산한다.
 * 단순 일간 수익률의 모표준편차 기준이며 annualize=true일 때 √252를 곱해
 * 기존 allocationWeight·priceRegimeSignal과 동일한 수치를 산출한다.
 */
export function rollingVolatilitySeries(
  closes: readonly number[],
  period: number,
  annualize = true,
): number[] {
  const n = closes.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (period < 2 || !Number.isInteger(period) || n <= period) return out;

  const returns = new Array<number>(n - 1);
  for (let i = 1; i < n; i++) {
    returns[i - 1] = closes[i - 1] > 0 ? closes[i] / closes[i - 1] - 1 : Number.NaN;
  }

  const bb = bollingerSeries(returns, period, 1);
  const scale = annualize ? Math.sqrt(252) : 1;
  for (let i = period; i < n; i++) {
    const std = bb.upper[i - 1] - bb.mid[i - 1];
    if (Number.isFinite(std)) {
      out[i] = std * scale;
    }
  }
  return out;
}

/**
 * 롤링 평균 거래대금(ADV, close × volume의 단순 이동평균) 시계열을 O(n)으로 계산한다.
 */
export function rollingAdvSeries(
  bars: readonly { close: number; volume: number }[],
  period: number,
): number[] {
  const notionals = bars.map((b) => b.close * b.volume);
  return smaSeries(notionals, period);
}

/**
 * 이동평균 이격도(100 × close / SMA(period)) 시계열을 O(n)으로 계산한다.
 */
export function disparitySeries(closes: readonly number[], period: number): number[] {
  const n = closes.length;
  const ma = smaSeries(closes, period);
  const out = new Array<number>(n).fill(Number.NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(ma[i]) && ma[i] > 0) {
      out[i] = (100 * closes[i]) / ma[i];
    }
  }
  return out;
}

/**
 * 시계열 모멘텀(TS Momentum: closes[t - skip] / closes[t - lookback] - 1)을 O(n)으로 계산한다.
 */
export function tsMomentumSeries(
  closes: readonly number[],
  lookback: number,
  skip = 0,
): number[] {
  const n = closes.length;
  const out = new Array<number>(n).fill(Number.NaN);
  if (
    !Number.isInteger(lookback) ||
    !Number.isInteger(skip) ||
    lookback < 1 ||
    skip < 0 ||
    skip >= lookback ||
    n <= lookback
  ) {
    return out;
  }

  for (let i = lookback; i < n; i++) {
    const base = closes[i - lookback];
    const recent = closes[i - skip];
    if (Number.isFinite(base) && base > 0 && Number.isFinite(recent) && recent > 0) {
      out[i] = recent / base - 1;
    }
  }
  return out;
}

// 단일 관측치(마지막 시점 스칼라) 지표 SSOT — shared/indicators.ts 호환 위임 래퍼

/** 마지막 관측 시점의 단순 이동평균(SMA)을 반환한다. */
export function sma(values: readonly number[], period: number): number {
  if (period < 1 || !Number.isInteger(period) || values.length < period) return Number.NaN;
  return smaSeries(values.slice(-period), period)[period - 1];
}

/** 마지막 관측 시점의 지수 이동평균(EMA)을 반환한다. */
export const ema = (values: readonly number[], period: number): number =>
  emaSeries(values, period).at(-1) ?? Number.NaN;

/** 마지막 관측 시점의 와일더 평활(Wilder's Smoothing) 값을 반환한다. */
export const wilder = (values: readonly number[], period: number): number =>
  wilderSeries(values, period).at(-1) ?? Number.NaN;

/** 마지막 period개 구간의 최댓값을 호출 스택 한계 없이 O(period)로 반환한다. */
export function rollingHighest(values: readonly number[], period: number): number {
  if (period < 1 || !Number.isInteger(period) || values.length < period) return Number.NaN;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = values.length - period; i < values.length; i++) {
    if (!Number.isFinite(values[i])) return Number.NaN;
    if (values[i] > max) max = values[i];
  }
  return max;
}

/** 마지막 period개 구간의 최솟값을 호출 스택 한계 없이 O(period)로 반환한다. */
export function rollingLowest(values: readonly number[], period: number): number {
  if (period < 1 || !Number.isInteger(period) || values.length < period) return Number.NaN;
  let min = Number.POSITIVE_INFINITY;
  for (let i = values.length - period; i < values.length; i++) {
    if (!Number.isFinite(values[i])) return Number.NaN;
    if (values[i] < min) min = values[i];
  }
  return min;
}

/** 거래량 단순 이동평균 별칭. */
export const averageVolume = sma;

/** 마지막 관측 시점의 평균 진폭(ATR)을 반환한다. */
export const atr = (bars: readonly HlcBar[], period: number): number =>
  atrSeries(bars, period).at(-1) ?? Number.NaN;

/** 마지막 관측 시점의 상대강도지수(RSI)를 반환한다. */
export const rsi = (closes: readonly number[], period: number): number =>
  rsiSeries(closes, period).at(-1) ?? Number.NaN;

/** 마지막 관측 시점의 볼린저 밴드(중심·상단·하단)를 반환한다. */
export function bollinger(closes: readonly number[], period: number, multiplier: number) {
  if (period < 1 || !Number.isInteger(period) || closes.length < period) {
    return { mid: Number.NaN, upper: Number.NaN, lower: Number.NaN };
  }
  const s = bollingerSeries(closes.slice(-period), period, multiplier);
  return { mid: s.mid[period - 1], upper: s.upper[period - 1], lower: s.lower[period - 1] };
}

/** 마지막 관측 시점의 MACD 값과 직전·현재 히스토그램을 반환한다. */
export function macd(closes: readonly number[], fast: number, slow: number, signal: number) {
  const n = closes.length;
  if (n === 0) return { value: Number.NaN, prevHist: Number.NaN, hist: Number.NaN };
  const s = macdSeries(closes, fast, slow, signal);
  return { value: s.line[n - 1], prevHist: n >= 2 ? s.hist[n - 2] : Number.NaN, hist: s.hist[n - 1] };
}

/** 마지막 관측 시점과 직전 시점의 +DI, -DI, ADX를 반환한다. */
export function dmi(bars: readonly HlcBar[], period: number) {
  const n = bars.length;
  if (period < 1 || !Number.isInteger(period) || n < period) {
    return { plusDI: 0, minusDI: 0, adx: Number.NaN, prev: { plusDI: 0, minusDI: 0, adx: Number.NaN } };
  }
  const s = adxDmiSeries(bars, period);
  const hasPrev = n > period;
  return {
    plusDI: s.plusDI[n - 1],
    minusDI: s.minusDI[n - 1],
    adx: s.adx[n - 1],
    prev: { plusDI: hasPrev ? s.plusDI[n - 2] : 0, minusDI: hasPrev ? s.minusDI[n - 2] : 0, adx: hasPrev ? s.adx[n - 2] : Number.NaN },
  };
}
