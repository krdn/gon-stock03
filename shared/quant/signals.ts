/**
 * 구조적 미래참조(Look-ahead) 차단 신호 엔진 모듈.
 * - 기존 단일 11종(shared/strategy-rules.ts 정합성 일치)
 * - 신규 P1 알파 4종(ts_momentum, zscore_reversion, ibs_reversion, ensemble)
 * - 기존 다종목 자산배분 5종(shared/portfolio-rules.ts 정합성 일치)
 *
 * 인덱스 t 판정 시 모든 지표와 가격 참조는 오직 0..t 구간에만 접근하며,
 * 실제 체결은 시뮬레이터에서 t+1 시가(변동성 돌파는 당일 돌파가)로 실행된다.
 */
import {
  adxDmiSeries,
  atrSeries,
  bollingerSeries,
  disparitySeries,
  donchianSeries,
  emaSeries,
  ibsSeries,
  keltnerSeries,
  macdSeries,
  rollingVolatilitySeries,
  rsiSeries,
  smaSeries,
  tsMomentumSeries,
  zscoreSeries,
} from './indicators.ts';
import type {
  AssetSeries,
  Bar,
  LegacyPortfolioSignalSpec,
  LegacySingleSignalSpec,
  P1SignalSpec,
  SignalDecision,
  SignalSpec,
  StrategyGenomeV1,
  TargetPosition,
  UniverseSeries,
} from './types.ts';

/** 단일 종목 보유 상태(신호 판정용). */
export interface SignalHoldingState {
  barsHeld: number;
  entryPrice?: number;
}

/** 다종목 포트폴리오 신호 평가 결과. */
export interface PortfolioSignalResult {
  weights: Record<string, number>;
  reason: string;
}

/**
 * 신호별 최소 준비 봉 수(warmup)를 계산한다.
 * 기존 shared/strategy-rules.ts의 warmup() 및 shared/portfolio-rules.ts의 portfolioWarmup()과 정합한다.
 */
export function signalWarmup(signal: SignalSpec): number {
  switch (signal.kind) {
    case 'volatility_breakout':
      return Math.max(signal.noiseLookback, signal.trendMaPeriod);
    case 'macd_momentum':
      return signal.slowPeriod + signal.signalPeriod + 10;
    case 'adx_dmi_trend':
      return 2 * signal.diPeriod;
    case 'bollinger_squeeze':
      return Math.max(signal.period + signal.squeezeLookback, 21);
    case 'ttm_squeeze':
      return signal.period + 2;
    case 'bollinger_percent_b':
      return Math.max(signal.bbPeriod, signal.rsiPeriod + 1) + 1;
    case 'low_volume_pullback':
      return Math.max(signal.trendSlowMa, 21 + signal.pullbackDays);
    case 'disparity_reversion':
      return signal.maPeriod;
    case 'ma_crossover':
      return Math.max(signal.slow + 1, signal.regimePeriod ?? 0, signal.minRelativeVolume ? 21 : 0);
    case 'donchian_breakout':
      return Math.max(signal.entryLookback, 20) + 1;
    case 'rsi2_pullback':
      return Math.max(signal.longTrendMa, signal.exitShortMa, signal.rsiPeriod + 1);
    case 'ts_momentum':
      return Math.max(signal.lookbackDays + 1, signal.volLookback + 1);
    case 'zscore_reversion':
      return Math.max(signal.lookback, signal.trendMaPeriod) + 1;
    case 'ibs_reversion':
      return Math.max(signal.trendMaPeriod, 20) + 1;
    case 'ensemble': {
      const memberMax = signal.members.reduce(
        (acc, member) => Math.max(acc, signalWarmup(member.signal)),
        1,
      );
      const regimeWarmup = signal.regimeWeighting?.enabled
        ? Math.max(signal.regimeWeighting.trendMaPeriod, signal.regimeWeighting.volLookback + 1)
        : 0;
      return Math.max(memberMax, regimeWarmup);
    }
    case 'dual_momentum':
      return signal.lookbackDays + 1;
    case 'faber_gtaa':
      return signal.smaPeriod;
    case 'krx_sector_rs':
      return signal.rsLookbackDays + 1;
    case 'clenow_momentum':
      return Math.max(signal.regressionDays, signal.regimeSmaPeriod, signal.atrPeriod + 1);
    case 'price_regime':
      return Math.max(signal.trendSmaPeriod, signal.volLookback + 1);
  }
}

/**
 * 사이징과 가드레일까지 포함한 전략 게놈 전체의 워밍업 봉 수를 반환한다.
 */
export function genomeWarmup(
  genome: Pick<StrategyGenomeV1, 'signal' | 'sizing' | 'risk'>,
): number {
  let n = signalWarmup(genome.signal);
  if (genome.sizing.kind === 'vol_target') {
    n = Math.max(n, genome.sizing.volLookback + 1);
  } else if (genome.sizing.kind === 'atr_risk') {
    n = Math.max(n, genome.sizing.atrPeriod + 1);
  }
  if (!genome.risk.unconstrained) {
    for (const rule of genome.risk.rules) {
      if (rule.kind === 'trailing_chandelier' || rule.kind === 'stop_atr') {
        n = Math.max(n, Number(rule.params.atrPeriod ?? 14));
      } else if (rule.kind === 'vol_target') {
        n = Math.max(n, Number(rule.params.volLookback ?? 20) + 1);
      } else if (rule.kind === 'regime_block') {
        n = Math.max(
          n,
          Number(rule.params.trendMaPeriod ?? 100),
          Number(rule.params.volLookback ?? 20) + 1,
        );
      } else if (rule.kind === 'liquidity_cap') {
        n = Math.max(n, Number(rule.params.advLookback ?? 20));
      }
    }
  }
  return n;
}

/**
 * 다종목 포트폴리오 신호 여부 판별.
 */
export function isPortfolioSignal(signal: SignalSpec): signal is LegacyPortfolioSignalSpec {
  return (
    signal.kind === 'dual_momentum' ||
    signal.kind === 'faber_gtaa' ||
    signal.kind === 'krx_sector_rs' ||
    signal.kind === 'clenow_momentum' ||
    signal.kind === 'price_regime'
  );
}

/** 단일 종목 O(n) 지표 캐시 컨텍스트(미래 봉 참조 불가, 인덱스 t 이전 결과만 조회). */
export interface AssetIndicatorCache {
  readonly code: string;
  readonly bars: readonly Bar[];
  readonly closes: readonly number[];
  readonly volumes: readonly number[];
  readonly ibs: readonly number[];
  sma(period: number): readonly number[];
  ema(period: number): readonly number[];
  rsi(period: number): readonly number[];
  atr(period: number): readonly number[];
  bollinger(period: number, mult: number): ReturnType<typeof bollingerSeries>;
  donchian(period: number): ReturnType<typeof donchianSeries>;
  macd(fast: number, slow: number, sig: number): ReturnType<typeof macdSeries>;
  adxDmi(period: number): ReturnType<typeof adxDmiSeries>;
  keltner(period: number, mult: number): ReturnType<typeof keltnerSeries>;
  zscore(period: number): readonly number[];
  rollingVol(period: number, annualize?: boolean): readonly number[];
  disparity(period: number): readonly number[];
  tsMomentum(lookback: number, skip?: number): readonly number[];
  volSma(period: number): readonly number[];
  noiseSma(period: number): readonly number[];
}

/**
 * 단일 종목 봉 배열의 날짜가 엄격 오름차순·유일 문자열인지 검증한다.
 */
export function validateBarDatesAscending(bars: readonly Bar[], label = 'asset'): void {
  for (let i = 0; i < bars.length; i++) {
    const d = bars[i]?.date;
    if (typeof d !== 'string' || d.length === 0) {
      throw new Error(`시계열 날짜 검증 실패(${label}[${i}]): 비어 있거나 문자열이 아닌 날짜입니다.`);
    }
    if (i > 0 && !(d > bars[i - 1].date)) {
      throw new Error(
        `시계열 날짜 검증 실패(${label}[${i}]): 날짜가 엄격 오름차순·유일하지 않습니다(prev=${bars[i - 1].date}, curr=${d}).`,
      );
    }
  }
}

/**
 * 유니버스 공통 날짜 격자(엄격 오름차순·유일)와 전 종목 봉 길이·날짜 100% 일치를 검증한다.
 * 어긋나면 즉시 명시적 Error를 던져 서로 다른 날 봉 간 체결·비교를 원천 차단한다.
 */
export function validateUniverseDateAlignment(
  universe: UniverseSeries,
  requiredCodes?: readonly string[],
): void {
  const dates = universe.dates;
  if (!Array.isArray(dates) || dates.length === 0) {
    throw new Error('유니버스 날짜 격자가 비어 있습니다.');
  }
  for (let i = 0; i < dates.length; i++) {
    const d = dates[i];
    if (typeof d !== 'string' || d.length === 0) {
      throw new Error(`유니버스 공통 날짜 격자[${i}]가 유효한 문자열이 아닙니다.`);
    }
    if (i > 0 && !(d > dates[i - 1])) {
      throw new Error(
        `유니버스 공통 날짜 격자가 엄격 오름차순·유일하지 않습니다(idx=${i}, prev=${dates[i - 1]}, curr=${d}).`,
      );
    }
  }

  const seenCodes = new Set<string>();
  for (const asset of universe.assets) {
    if (seenCodes.has(asset.code)) {
      throw new Error(`유니버스에 중복 종목 코드(${asset.code})가 존재합니다.`);
    }
    seenCodes.add(asset.code);
    if (asset.bars.length !== dates.length) {
      throw new Error(
        `종목(${asset.code}) 봉 길이(${asset.bars.length})가 유니버스 공통 날짜 길이(${dates.length})와 일치하지 않습니다.`,
      );
    }
    validateBarDatesAscending(asset.bars, asset.code);
    for (let i = 0; i < dates.length; i++) {
      if (asset.bars[i].date !== dates[i]) {
        throw new Error(
          `종목(${asset.code}) 인덱스 ${i} 날짜(${asset.bars[i].date})가 공통 격자(${dates[i]})와 불일치합니다.`,
        );
      }
    }
  }

  if (requiredCodes) {
    for (const code of requiredCodes) {
      if (!seenCodes.has(code)) {
        throw new Error(`유니버스에 필요한 종목(${code}) 시계열이 없습니다.`);
      }
    }
  }
}

/**
 * 단일 종목의 지표 캐시를 생성한다. 각 지표는 최초 요청 시 전체 배열을 O(n)으로 한 번만 계산하며
 * 모든 지표가 인과적(causal: 인덱스 t는 0..t만 의존)이므로 미래참조 누수가 구조적으로 불가능하다.
 */
export function createAssetIndicatorCache(asset: Pick<AssetSeries, 'code' | 'bars'>): AssetIndicatorCache {
  validateBarDatesAscending(asset.bars, asset.code);
  const bars = asset.bars;
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);
  const ibs = ibsSeries(bars);

  const smaMap = new Map<number, number[]>();
  const emaMap = new Map<number, number[]>();
  const rsiMap = new Map<number, number[]>();
  const atrMap = new Map<number, number[]>();
  const bbMap = new Map<string, ReturnType<typeof bollingerSeries>>();
  const donchianMap = new Map<number, ReturnType<typeof donchianSeries>>();
  const macdMap = new Map<string, ReturnType<typeof macdSeries>>();
  const adxMap = new Map<number, ReturnType<typeof adxDmiSeries>>();
  const keltnerMap = new Map<string, ReturnType<typeof keltnerSeries>>();
  const zscoreMap = new Map<number, number[]>();
  const volMap = new Map<string, number[]>();
  const dispMap = new Map<number, number[]>();
  const tsmomMap = new Map<string, number[]>();
  const volSmaMap = new Map<number, number[]>();
  const noiseSmaMap = new Map<number, number[]>();
  let noiseSeriesCache: number[] | null = null;

  return {
    code: asset.code,
    bars,
    closes,
    volumes,
    ibs,
    sma(period) {
      let cached = smaMap.get(period);
      if (!cached) {
        cached = smaSeries(closes, period);
        smaMap.set(period, cached);
      }
      return cached;
    },
    ema(period) {
      let cached = emaMap.get(period);
      if (!cached) {
        cached = emaSeries(closes, period);
        emaMap.set(period, cached);
      }
      return cached;
    },
    rsi(period) {
      let cached = rsiMap.get(period);
      if (!cached) {
        cached = rsiSeries(closes, period);
        rsiMap.set(period, cached);
      }
      return cached;
    },
    atr(period) {
      let cached = atrMap.get(period);
      if (!cached) {
        cached = atrSeries(bars, period);
        atrMap.set(period, cached);
      }
      return cached;
    },
    bollinger(period, mult) {
      const key = `${period}:${mult}`;
      let cached = bbMap.get(key);
      if (!cached) {
        cached = bollingerSeries(closes, period, mult);
        bbMap.set(key, cached);
      }
      return cached;
    },
    donchian(period) {
      let cached = donchianMap.get(period);
      if (!cached) {
        cached = donchianSeries(bars, period);
        donchianMap.set(period, cached);
      }
      return cached;
    },
    macd(fast, slow, sig) {
      const key = `${fast}:${slow}:${sig}`;
      let cached = macdMap.get(key);
      if (!cached) {
        cached = macdSeries(closes, fast, slow, sig);
        macdMap.set(key, cached);
      }
      return cached;
    },
    adxDmi(period) {
      let cached = adxMap.get(period);
      if (!cached) {
        cached = adxDmiSeries(bars, period);
        adxMap.set(period, cached);
      }
      return cached;
    },
    keltner(period, mult) {
      const key = `${period}:${mult}`;
      let cached = keltnerMap.get(key);
      if (!cached) {
        cached = keltnerSeries(bars, period, mult);
        keltnerMap.set(key, cached);
      }
      return cached;
    },
    zscore(period) {
      let cached = zscoreMap.get(period);
      if (!cached) {
        cached = zscoreSeries(closes, period);
        zscoreMap.set(period, cached);
      }
      return cached;
    },
    rollingVol(period, annualize = true) {
      const key = `${period}:${annualize ? 1 : 0}`;
      let cached = volMap.get(key);
      if (!cached) {
        cached = rollingVolatilitySeries(closes, period, annualize);
        volMap.set(key, cached);
      }
      return cached;
    },
    disparity(period) {
      let cached = dispMap.get(period);
      if (!cached) {
        cached = disparitySeries(closes, period);
        dispMap.set(period, cached);
      }
      return cached;
    },
    tsMomentum(lookback, skip = 0) {
      const key = `${lookback}:${skip}`;
      let cached = tsmomMap.get(key);
      if (!cached) {
        cached = tsMomentumSeries(closes, lookback, skip);
        tsmomMap.set(key, cached);
      }
      return cached;
    },
    volSma(period) {
      let cached = volSmaMap.get(period);
      if (!cached) {
        cached = smaSeries(volumes, period);
        volSmaMap.set(period, cached);
      }
      return cached;
    },
    noiseSma(period) {
      let cached = noiseSmaMap.get(period);
      if (!cached) {
        if (!noiseSeriesCache) {
          noiseSeriesCache = bars.map((b) => {
            const width = b.high - b.low;
            return width > 0 ? 1 - Math.abs(b.open - b.close) / width : 0.5;
          });
        }
        cached = smaSeries(noiseSeriesCache, period);
        noiseSmaMap.set(period, cached);
      }
      return cached;
    },
  };
}

/**
 * 윌리엄스 변동성 돌파의 전일(t = execIndex - 1) 기준 인과적 진입 대기(armed) 여부를 판정한다.
 * 당일 봉(execIndex)의 시가·고가·저가·종가는 일절 참조하지 않는다.
 */
export function isBreakoutArmed(
  cache: AssetIndicatorCache,
  execIndex: number,
  rule: Extract<LegacySingleSignalSpec, { kind: 'volatility_breakout' }>,
): boolean {
  const prevIdx = execIndex - 1;
  if (prevIdx < 0 || execIndex >= cache.bars.length) return false;
  const requiredPrior = signalWarmup(rule);
  if (execIndex < requiredPrior) return false;

  const prev = cache.bars[prevIdx];
  const range = prev.high - prev.low;
  const trendMa = cache.sma(rule.trendMaPeriod)[prevIdx];
  if (range <= 0 || !Number.isFinite(trendMa) || prev.close <= trendMa) return false;

  const k = rule.useAdaptiveNoise ? cache.noiseSma(rule.noiseLookback)[prevIdx] : rule.k;
  return Number.isFinite(k);
}

/**
 * 윌리엄스 변동성 돌파의 당일 목표가 진입 판정(전일 t = execIndex - 1 기준, 당일 시가·고가만 참조).
 * 기존 shared/strategy-rules.ts의 breakoutEntry()와 정확히 일치한다.
 */
export function evaluateBreakoutEntry(
  cache: AssetIndicatorCache,
  execIndex: number,
  rule: Extract<LegacySingleSignalSpec, { kind: 'volatility_breakout' }>,
): number | undefined {
  if (!isBreakoutArmed(cache, execIndex, rule)) return undefined;
  const prevIdx = execIndex - 1;
  const prev = cache.bars[prevIdx];
  const today = cache.bars[execIndex];
  const range = prev.high - prev.low;
  const k = rule.useAdaptiveNoise ? cache.noiseSma(rule.noiseLookback)[prevIdx] : rule.k;
  const target = today.open + k * range;
  if (today.high >= target) {
    return Math.max(today.open, target);
  }
  return undefined;
}

/**
 * 단일 종목 신호를 결정 봉 인덱스 t(0..t 과거/당일 봉만 접근)에서 평가한다.
 * 반환값은 TargetPosition(진입 targetWeight>0, 청산 targetWeight=0) 또는 Abstain이다.
 */
export function evaluateSingleSignalAt(
  cache: AssetIndicatorCache,
  t: number,
  signal: LegacySingleSignalSpec | P1SignalSpec,
  holding?: SignalHoldingState,
  benchmarkCache?: AssetIndicatorCache,
): SignalDecision {
  const abstain = (reason: string): SignalDecision => ({ kind: 'abstain', code: cache.code, reason });
  const buy = (targetWeight: number, reason: string, confidence = 1): TargetPosition => ({
    kind: 'target',
    code: cache.code,
    targetWeight: Math.min(1, Math.max(0, targetWeight)),
    sideHint: 'buy',
    reason,
    confidence,
  });
  const sell = (reason: string): TargetPosition => ({
    kind: 'target',
    code: cache.code,
    targetWeight: 0,
    sideHint: 'sell',
    reason,
  });

  if (t < 0 || t >= cache.bars.length) return abstain('유효 봉 범위 밖');
  const minBars = signalWarmup(signal);
  if (t + 1 < minBars) return abstain('준비 봉 부족');

  const bars = cache.bars;
  const closes = cache.closes;
  const volumes = cache.volumes;
  const last = bars[t];

  switch (signal.kind) {
    case 'volatility_breakout': {
      if (holding && holding.barsHeld >= signal.holdDays) {
        return sell('목표 보유 기간 경과 시가 청산');
      }
      return abstain('당일 돌파 대기');
    }

    case 'ma_crossover': {
      const maFn = signal.maType === 'ema' ? (p: number) => cache.ema(p) : (p: number) => cache.sma(p);
      const fast = maFn(signal.fast);
      const slow = maFn(signal.slow);
      const before = fast[t - 1] - slow[t - 1];
      const now = fast[t] - slow[t];
      if (!Number.isFinite(before) || !Number.isFinite(now)) return abstain('지표 준비 중');
      if (before >= 0 && now < 0) return sell('단기선이 장기선을 하향 돌파');
      if (before <= 0 && now > 0) {
        const regimeOk = !signal.regimePeriod || last.close > maFn(signal.regimePeriod)[t];
        const volOk =
          !signal.minRelativeVolume ||
          volumes[t] >= signal.minRelativeVolume * cache.volSma(20)[t - 1];
        if (regimeOk && volOk) return buy(1, '단기선이 장기선을 상향 돌파하고 진입 조건 충족');
      }
      return abstain('매매 조건 미충족');
    }

    case 'donchian_breakout': {
      const entryCh = cache.donchian(signal.entryLookback);
      const exitCh = cache.donchian(signal.exitLookback);
      if (last.close <= exitCh.lowestLow[t - 1]) return sell('직전 채널 하단 도달');
      if (
        last.close >= entryCh.highestHigh[t - 1] &&
        volumes[t] > signal.volumeMultiplier * cache.volSma(20)[t - 1]
      ) {
        return buy(1, '직전 채널 상단 돌파와 거래량 증가');
      }
      return abstain('매매 조건 미충족');
    }

    case 'rsi2_pullback': {
      const osc = cache.rsi(signal.rsiPeriod)[t];
      const shortMa = cache.sma(signal.exitShortMa)[t];
      const longMa = cache.sma(signal.longTrendMa)[t];
      if (holding && holding.barsHeld >= signal.maxHoldingDays) return sell('최대 보유 봉 도달');
      if (holding && (last.close >= shortMa || osc >= 70)) return sell('단기 평균 또는 RSI 회복');
      if (!holding && last.close > longMa && last.close < shortMa && osc <= signal.oversoldThreshold) {
        return buy(1, '장기 상승 추세에서 단기 과매도');
      }
      return abstain('매매 조건 미충족');
    }

    case 'macd_momentum': {
      const m = cache.macd(signal.fastPeriod, signal.slowPeriod, signal.signalPeriod);
      const value = m.line[t];
      const hist = m.hist[t];
      const prevHist = m.hist[t - 1];
      if (!Number.isFinite(hist) || !Number.isFinite(prevHist)) return abstain('지표 준비 중');
      if (prevHist >= 0 && hist < 0) return sell('MACD 히스토그램 하향 반전');
      if (prevHist <= 0 && hist > 0 && (!signal.requireZeroLineAbove || value > 0)) {
        return buy(1, 'MACD 히스토그램 상향 돌파');
      }
      return abstain('매매 조건 미충족');
    }

    case 'adx_dmi_trend': {
      const d = cache.adxDmi(signal.diPeriod);
      const plusDI = d.plusDI[t];
      const minusDI = d.minusDI[t];
      const adxNow = d.adx[t];
      const adxPrev = d.adx[t - 1];
      if (!Number.isFinite(plusDI) || !Number.isFinite(minusDI)) return abstain('지표 준비 중');
      if (plusDI < minusDI) return sell('-DI가 +DI를 상향 역전');
      if (plusDI > minusDI && adxNow >= signal.adxThreshold && adxNow > adxPrev) {
        return buy(1, '+DI 우위 및 ADX 추세 강도 충족');
      }
      return abstain('매매 조건 미충족');
    }

    case 'bollinger_squeeze': {
      const bb = cache.bollinger(signal.period, signal.stdDevMultiplier);
      if (last.close < bb.mid[t]) return sell('볼린저 중심선 하향 이탈');
      if (last.close <= bb.upper[t]) return abstain('매매 조건 미충족');
      // shared/strategy-rules.ts 정합: 직전 squeezeLookback개 폭 [t - squeezeLookback .. t - 1] 기준
      const widths: number[] = [];
      for (let k = t - signal.squeezeLookback; k <= t - 1; k++) {
        widths.push(bb.width[k]);
      }
      if (widths.some((w) => !Number.isFinite(w))) return abstain('밴드 폭 준비 중');
      const rank = Math.ceil((widths.length * signal.squeezePercentile) / 100) - 1;
      const sorted = [...widths].sort((a, b) => a - b);
      const threshold = sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
      const recentMin = Math.min(...widths.slice(-5));
      if (recentMin <= threshold && volumes[t] > 1.2 * cache.volSma(20)[t - 1]) {
        return buy(1, '볼린저 스퀴즈 수축 후 상단 돌파와 거래량 증가');
      }
      return abstain('매매 조건 미충족');
    }

    case 'ttm_squeeze': {
      const bb = cache.bollinger(signal.period, signal.bbMult);
      const kc = cache.keltner(signal.period, signal.kcMult);
      const dc = cache.donchian(signal.period);
      const sm = cache.sma(signal.period);
      const momentumAt = (idx: number) => closes[idx] - (dc.mid[idx] + sm[idx]) / 2;
      const isSqueezed = (idx: number) => bb.upper[idx] < kc.upper[idx] && bb.lower[idx] > kc.lower[idx];
      const now = momentumAt(t);
      const prev = momentumAt(t - 1);
      const prev2 = momentumAt(t - 2);
      if (!Number.isFinite(now) || !Number.isFinite(prev) || !Number.isFinite(prev2)) {
        return abstain('지표 준비 중');
      }
      if (now < 0 || (now > 0 && now < prev && prev < prev2)) {
        return sell('TTM 모멘텀 음전환 또는 2봉 연속 둔화');
      }
      if (now > 0 && now > prev && isSqueezed(t - 1) && !isSqueezed(t)) {
        return buy(1, '켈트너-볼린저 스퀴즈 해제 및 양의 모멘텀 발산');
      }
      return abstain('매매 조건 미충족');
    }

    case 'bollinger_percent_b': {
      const bb = cache.bollinger(signal.bbPeriod, signal.bbStdDev);
      const now = bb.percentB[t];
      const prev = bb.percentB[t - 1];
      if (!Number.isFinite(now) || !Number.isFinite(prev)) return abstain('지표 준비 중');
      if (now >= signal.exitPercentB) return sell('볼린저 %B 목표 수준 회복');
      if (
        prev <= 0.05 &&
        now > prev &&
        last.close > closes[t - 1] &&
        cache.rsi(signal.rsiPeriod)[t] <= signal.rsiOversold
      ) {
        return buy(1, '볼린저 하단 과매도 반등 및 RSI 기준 충족');
      }
      return abstain('매매 조건 미충족');
    }

    case 'low_volume_pullback': {
      const fast = cache.sma(signal.trendFastMa)[t];
      const slow = cache.sma(signal.trendSlowMa)[t];
      let minPullLow = Number.POSITIVE_INFINITY;
      let pullVolSum = 0;
      const pullStart = t - signal.pullbackDays;
      for (let k = pullStart; k <= t - 1; k++) {
        if (bars[k].low < minPullLow) minPullLow = bars[k].low;
        pullVolSum += bars[k].volume;
      }
      if (last.close < fast || last.close <= minPullLow) {
        return sell('단기 추세선 또는 눌림목 저점 하향 이탈');
      }
      const anchorClose = closes[pullStart - 1];
      let allBelowAnchor = true;
      for (let k = pullStart; k <= t - 1; k++) {
        if (!(closes[k] < anchorClose)) {
          allBelowAnchor = false;
          break;
        }
      }
      const pullAvgVol = pullVolSum / signal.pullbackDays;
      if (
        fast > slow &&
        last.close > slow &&
        allBelowAnchor &&
        pullAvgVol <= signal.maxVolumeRatio * cache.volSma(20)[t - 1] &&
        last.close > last.open &&
        last.close > bars[t - 1].high
      ) {
        return buy(1, '상승 추세 중 거래량 고갈 눌림목 후 고가 돌파 반전');
      }
      return abstain('매매 조건 미충족');
    }

    case 'disparity_reversion': {
      const ratio = cache.disparity(signal.maPeriod)[t];
      if (
        ratio >= signal.sellDisparity ||
        (holding?.entryPrice !== undefined && last.close <= holding.entryPrice * (1 - signal.stopLossPct / 100))
      ) {
        return sell('목표 이격도 복원 또는 손절 기준 도달');
      }
      if (ratio <= signal.buyDisparity && last.high > last.low && (last.close - last.low) / (last.high - last.low) >= 0.4) {
        return buy(1, '과대 이격 괴리 후 하단 반등 마감');
      }
      return abstain('매매 조건 미충족');
    }

    case 'ts_momentum': {
      const mom = cache.tsMomentum(signal.lookbackDays, signal.skipDays)[t];
      const annVol = cache.rollingVol(signal.volLookback, true)[t];
      if (!Number.isFinite(mom) || !Number.isFinite(annVol)) return abstain('지표 준비 중');
      if (mom > signal.threshold) {
        const volScale = (signal.targetAnnualVolPct / 100) / Math.max(0.05, annVol);
        const weight = Math.min(1, Math.max(0.1, volScale));
        return buy(weight, `시계열 모멘텀 우위(${(mom * 100).toFixed(1)}%) · 변동성 스케일 적용`);
      }
      if (holding) {
        return sell(`시계열 모멘텀 기준 하회(${(mom * 100).toFixed(1)}%)`);
      }
      return abstain('시계열 모멘텀 미충족');
    }

    case 'zscore_reversion': {
      const z = cache.zscore(signal.lookback)[t];
      const trend = cache.sma(signal.trendMaPeriod)[t];
      if (!Number.isFinite(z) || !Number.isFinite(trend)) return abstain('지표 준비 중');
      if (holding && (z >= signal.exitZ || (signal.stopZ !== undefined && z <= -Math.abs(signal.stopZ)))) {
        return sell(z >= signal.exitZ ? 'Z-score 평균 회귀 완료' : 'Z-score 극단 이탈 손절');
      }
      if (!holding && last.close > trend && z <= -Math.abs(signal.entryZ)) {
        return buy(1, `상승 추세 중 Z-score 과매도(${z.toFixed(2)}) 진입`);
      }
      return abstain('Z-score 조건 미충족');
    }

    case 'ibs_reversion': {
      const ibsVal = cache.ibs[t];
      const trend = cache.sma(signal.trendMaPeriod)[t];
      if (!Number.isFinite(ibsVal) || !Number.isFinite(trend)) return abstain('지표 준비 중');
      if (holding && (ibsVal >= signal.exitIbs || holding.barsHeld >= signal.maxHoldDays)) {
        return sell(ibsVal >= signal.exitIbs ? 'IBS 단기 반등 목표 도달' : 'IBS 최대 보유 기간 만료');
      }
      if (!holding && last.close > trend && ibsVal <= signal.entryIbs) {
        return buy(1, `상승 추세 중 IBS 과매도(${ibsVal.toFixed(2)}) 단기 반전 진입`);
      }
      return abstain('IBS 조건 미충족');
    }

    case 'ensemble': {
      let weightedVote = 0;
      for (const member of signal.members) {
        if (isPortfolioSignal(member.signal)) continue;
        const decision = evaluateSingleSignalAt(cache, t, member.signal, holding, benchmarkCache);
        if (decision.kind === 'target') {
          if (decision.sideHint === 'sell' || decision.targetWeight <= 0) {
            weightedVote -= member.weight;
          } else {
            weightedVote += member.weight * decision.targetWeight;
          }
        }
      }

      // 과거 데이터 전용 4분면 레짐 가중(지수 추세 × 변동성)
      let regimeScale = 1;
      if (signal.regimeWeighting?.enabled) {
        const rw = signal.regimeWeighting;
        const ref = benchmarkCache ?? cache;
        const refClose = ref.closes[t];
        const refMa = ref.sma(rw.trendMaPeriod)[t];
        const refVolPct = ref.rollingVol(rw.volLookback, true)[t] * 100;
        if (Number.isFinite(refClose) && Number.isFinite(refMa) && Number.isFinite(refVolPct)) {
          const isBull = refClose > refMa;
          const isLowVol = refVolPct <= rw.volThresholdAnnualPct;
          const qm = rw.quadrantMultipliers ?? {
            bullLowVol: 1.0,
            bullHighVol: 0.7,
            bearLowVol: 0.4,
            bearHighVol: 0.2,
          };
          if (isBull && isLowVol) regimeScale = qm.bullLowVol;
          else if (isBull && !isLowVol) regimeScale = qm.bullHighVol;
          else if (!isBull && isLowVol) regimeScale = qm.bearLowVol;
          else regimeScale = qm.bearHighVol;
        }
      }

      if (weightedVote >= signal.threshold && regimeScale > 0) {
        const targetWeight = Math.min(1, Math.max(0.05, weightedVote * regimeScale));
        return buy(targetWeight, `앙상블 가중 투표 통과(점수 ${weightedVote.toFixed(2)}, 레짐 배수 ${regimeScale.toFixed(2)})`, Math.min(1, weightedVote));
      }
      if (weightedVote <= -signal.threshold || (holding && regimeScale === 0)) {
        return sell(`앙상블 청산 투표 통과(점수 ${weightedVote.toFixed(2)})`);
      }
      return abstain(`앙상블 투표 중립(점수 ${weightedVote.toFixed(2)})`);
    }
  }
}

/** 다종목 회귀 모멘텀 점수(shared/portfolio-rules.ts regressionScore와 정확히 일치). */
function clenowRegressionScore(closes: readonly number[]): number {
  const n = closes.length;
  if (n < 2) return 0;
  const logs = new Array<number>(n);
  let mean = 0;
  for (let i = 0; i < n; i++) {
    if (closes[i] <= 0 || !Number.isFinite(closes[i])) return 0;
    const lv = Math.log(closes[i]);
    logs[i] = lv;
    mean += lv;
  }
  mean /= n;
  const mid = (n - 1) / 2;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - mid;
    const dy = logs[i] - mean;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (sxx <= 0 || syy <= 0 || !Number.isFinite(sxx) || !Number.isFinite(syy) || !Number.isFinite(sxy)) {
    return 0;
  }
  const beta = sxy / sxx;
  const r2 = (sxy * sxy) / (sxx * syy);
  return beta > 0 && Number.isFinite(r2) ? 252 * beta * Math.min(1, Math.max(0, r2)) : 0;
}

function validPriceBar(bar: Bar | undefined): boolean {
  return (
    bar !== undefined &&
    Number.isFinite(bar.high) &&
    bar.low > 0 &&
    bar.low <= bar.close &&
    bar.close <= bar.high
  );
}

function clampPortfolioWeights(rule: LegacyPortfolioSignalSpec, weights: Record<string, number>): void {
  const ordered = rule.safeAsset ? [...rule.assets, rule.safeAsset] : [...rule.assets];
  for (const order of [ordered, Object.keys(weights)]) {
    let allocated = 0;
    for (const code of order) {
      const current = weights[code] ?? 0;
      weights[code] = Math.max(0, Math.min(current, 1 - allocated));
      allocated += weights[code];
    }
  }
}

/**
 * 다종목 자산배분 5종(dual_momentum, faber_gtaa, krx_sector_rs, clenow_momentum, price_regime)의
 * 인덱스 t(0..t만 참조) 목표 비중을 계산한다.
 * 기존 shared/portfolio-rules.ts의 targetWeights()와 정합성을 유지한다.
 */
export function evaluatePortfolioSignalAt(
  caches: ReadonlyMap<string, AssetIndicatorCache>,
  t: number,
  rule: LegacyPortfolioSignalSpec,
): PortfolioSignalResult {
  const allCodes = rule.safeAsset ? [...rule.assets, rule.safeAsset] : [...rule.assets];
  const weights: Record<string, number> = Object.fromEntries(allCodes.map((c) => [c, 0]));
  const warmup = signalWarmup(rule);
  if (t < warmup - 1) {
    return { weights, reason: '준비 봉 부족' };
  }

  if (rule.kind === 'price_regime') {
    const code = rule.assets[0];
    const cache = caches.get(code);
    if (!cache || t >= cache.bars.length) {
      if (rule.safeAsset) weights[rule.safeAsset] = 1;
      return { weights, reason: `레짐 위험회피 · ${code} 자료 부족` };
    }
    for (let k = t - warmup + 1; k <= t; k++) {
      if (!validPriceBar(cache.bars[k])) {
        if (rule.safeAsset) weights[rule.safeAsset] = 1;
        return { weights, reason: `레짐 위험회피 · ${code} 무효 봉 감지` };
      }
    }
    const close = cache.closes[t];
    const ma = cache.sma(rule.trendSmaPeriod)[t];
    let exposure = 0;
    let reason = `레짐 위험회피 · ${code} 종가≤SMA${rule.trendSmaPeriod}`;
    if (close > ma) {
      const volPct = cache.rollingVol(rule.volLookback, true)[t] * 100;
      if (Number.isFinite(volPct)) {
        if (volPct <= rule.maxAnnualVolPct) {
          exposure = 1;
          reason = `레짐 위험선호 · 연변동성 ${volPct.toFixed(1)}%`;
        } else {
          exposure = rule.cautionExposurePct / 100;
          reason = `레짐 경계 · 연변동성 ${volPct.toFixed(1)}% · 위험 노출 ${rule.cautionExposurePct}%`;
        }
      }
    }
    for (const asset of rule.assets) weights[asset] = exposure / rule.assets.length;
    if (rule.safeAsset) weights[rule.safeAsset] = Math.max(0, 1 - exposure);
    clampPortfolioWeights(rule, weights);
    return { weights, reason };
  }

  if (rule.kind === 'krx_sector_rs' || rule.kind === 'clenow_momentum') {
    const candidates: { code: string; score: number; atrPct: number }[] = [];
    for (const code of rule.assets) {
      const cache = caches.get(code);
      if (!cache || t >= cache.bars.length) continue;
      const close = cache.closes[t];
      if (rule.kind === 'krx_sector_rs') {
        const start = t - rule.rsLookbackDays;
        let ok = true;
        let maxHigh = 0;
        for (let k = start; k <= t; k++) {
          if (!validPriceBar(cache.bars[k])) {
            ok = false;
            break;
          }
          if (k > start && cache.bars[k].high > maxHigh) maxHigh = cache.bars[k].high;
        }
        if (!ok || maxHigh <= 0) continue;
        const ret = close / cache.closes[start] - 1;
        const keep = close / maxHigh;
        if (ret > 0 && Number.isFinite(ret) && keep >= 0.9) {
          candidates.push({ code, score: ret * keep, atrPct: 0 });
        }
      } else {
        const ma = cache.sma(rule.regimeSmaPeriod)[t];
        if (!Number.isFinite(ma) || close <= ma) continue;
        const slice = cache.closes.slice(t - rule.regressionDays + 1, t + 1);
        const score = clenowRegressionScore(slice);
        const atrVal = cache.atr(rule.atrPeriod)[t];
        if (score > 0 && Number.isFinite(atrVal) && close > 0) {
          candidates.push({ code, score, atrPct: atrVal / close });
        }
      }
    }

    const winners = candidates.sort((a, b) => b.score - a.score).slice(0, rule.topK);
    const isSector = rule.kind === 'krx_sector_rs';
    if (winners.length === 0) {
      if (rule.safeAsset) weights[rule.safeAsset] = 1;
      return {
        weights,
        reason: isSector ? '양의 상대강도·고점 유지 자산 없음' : '추세·양의 회귀 모멘텀 자산 없음',
      };
    }

    const equal = 1 / winners.length;
    const raw = winners.map(({ atrPct }) => {
      if (isSector) return Math.min(equal, rule.maxWeightPct / 100);
      const u = atrPct > 0 ? (rule.riskPerAssetBps / 10_000) / atrPct : equal;
      return Number.isFinite(u) && u > 0 ? u : equal;
    });
    const total = raw.reduce((s, w) => s + w, 0);
    for (let i = 0; i < winners.length; i++) {
      weights[winners[i].code] = raw[i] / Math.max(1, total);
    }
    if (rule.safeAsset) weights[rule.safeAsset] = Math.max(0, 1 - total);
    clampPortfolioWeights(rule, weights);
    return {
      weights,
      reason: isSector
        ? `상대강도 상위 ${winners.map((w) => w.code).join(',')}`
        : `회귀 모멘텀 상위 ${winners.map((w) => w.code).join(',')}`,
    };
  }

  // dual_momentum 또는 faber_gtaa
  let winner: string | null = rule.safeAsset;
  let best = 0;
  let selected = 0;
  for (const code of rule.assets) {
    const cache = caches.get(code);
    if (!cache || t >= cache.bars.length) continue;
    if (rule.kind === 'dual_momentum') {
      const mom = cache.closes[t] / cache.closes[t - rule.lookbackDays] - 1;
      if (mom > best) {
        best = mom;
        winner = code;
      }
    } else {
      const mean = cache.sma(rule.smaPeriod)[t];
      if (Number.isFinite(mean) && cache.closes[t] > mean) {
        weights[code] = 1 / rule.assets.length;
        selected += 1;
      }
    }
  }

  if (rule.kind === 'dual_momentum') {
    if (winner) weights[winner] = 1;
    return {
      weights,
      reason: best > 0 ? `양의 모멘텀 1위 ${winner}` : '양의 모멘텀 없음',
    };
  }
  if (rule.safeAsset) {
    weights[rule.safeAsset] = (rule.assets.length - selected) / rule.assets.length;
  }
  return { weights, reason: `종가가 이동평균을 초과한 위험 자산 ${selected}종` };
}

/**
 * 전체 유니버스에 대한 날짜 정렬 검증 후 지표 캐시 맵을 생성한다.
 */
export function buildUniverseCaches(universe: UniverseSeries): Map<string, AssetIndicatorCache> {
  validateUniverseDateAlignment(universe);
  const map = new Map<string, AssetIndicatorCache>();
  for (const asset of universe.assets) {
    map.set(asset.code, createAssetIndicatorCache(asset));
  }
  return map;
}
