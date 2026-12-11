import { atr } from '../indicators.ts';
import {
  PORTFOLIO_CATALOG,
  isPortfolioRule,
  portfolioCodes,
  portfolioWarmup,
  targetWeights,
  type PortfolioRule,
} from '../portfolio-rules.ts';
import {
  createAssetIndicatorCache,
  evaluateSingleSignalAt,
  isPortfolioSignal,
  signalWarmup,
} from '../quant/signals.ts';
import type {
  LegacySingleSignalSpec,
  P1SignalSpec,
  RiskPolicyGenome,
  SignalSpec,
  SizingSpec,
} from '../quant/types.ts';
import {
  STRATEGY_CATALOG,
  breakoutEntry,
  evaluateClose,
  warmup,
  type ExitOverlay,
  type Holding,
  type RuleBar,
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
  type AnalystChartSourceMode,
  type AnalystChartZone,
  type ChartBarDto,
  type MultiAssetAllocationAnalystChartModel,
  type SingleSymbolAnalystChartModel,
} from './contract.ts';
import {
  KRX_CHART_COLORS,
  buildStrategyIndicatorSeries,
  buildVolumeLineSeries,
  compactDateToBusinessDay,
  getStrategyTagLabel,
} from './indicators.ts';
import {
  generatePortfolioTextbookScenario,
  generateSingleStrategyScenario,
} from './strategy-scenarios.ts';

/** 단일 전략 애널리스트 시각화 모델 조립 입력. */
export interface BuildStrategyAnalystChartInput {
  signal: LegacySingleSignalSpec | P1SignalSpec;
  overlay?: ExitOverlay;
  risk?: RiskPolicyGenome;
  sizing?: SizingSpec;
  sourceMode: Extract<AnalystChartSourceMode, 'textbook_synthetic' | 'local_preview'>;
  code?: string;
  name?: string;
  bars?: readonly ChartBarDto[];
}

/** 다종목 자산배분 애널리스트 시각화 모델 조립 입력. */
export interface BuildPortfolioAnalystChartInput {
  rule: PortfolioRule;
  risk?: RiskPolicyGenome;
  sourceMode: Extract<AnalystChartSourceMode, 'textbook_synthetic' | 'local_preview'>;
  assetNames?: Readonly<Record<string, string>>;
  barsByCode?: Readonly<Record<string, readonly ChartBarDto[]>>;
}

/** 20종 전략 애널리스트 요약 가이드. */
export interface StrategyAnalystSummary {
  title: string;
  buyWhen: string;
  sellWhen: string;
  cautionRegime: string;
  paramImpact: string;
  guardrailSummary: string;
}

interface SimulatedTradeEvent {
  barIndex: number;
  time: string;
  side: 'buy' | 'sell';
  price: number;
  reason: string;
}

const PORTFOLIO_COLORS = [
  KRX_CHART_COLORS.up,
  KRX_CHART_COLORS.teal,
  KRX_CHART_COLORS.indigo,
  KRX_CHART_COLORS.amber,
  KRX_CHART_COLORS.purple,
  KRX_CHART_COLORS.emerald,
  KRX_CHART_COLORS.down,
] as const;

const P1_AND_ENSEMBLE_GUIDE: Record<
  P1SignalSpec['kind'],
  { title: string; buyWhen: string; sellWhen: string; cautionRegime: string }
> = {
  ts_momentum: {
    title: 'P1 시계열 모멘텀 (TS Momentum)',
    buyWhen: '최근 관측 기간(skip 제외) 수익률이 기준 임계값을 넘으면 양의 추세로 판단해 진입하며, 목표 연변동성에 맞춰 비중을 조절해요.',
    sellWhen: '관측 수익률이 임계값 아래로 내려가면 보유 포지션을 정리해요.',
    cautionRegime: '추세가 급격히 꺾이는 변곡점이나 고변동성 장세에서는 진입·청산 엇박자가 날 수 있어요.',
  },
  zscore_reversion: {
    title: 'P1 Z-Score 평균회귀',
    buyWhen: '장기 추세선(SMA) 위에서 단기 가격의 표준화 편차(Z-score)가 진입 기준(-entryZ) 이하로 과도하게 밀릴 때 매수해요.',
    sellWhen: '가격이 평균으로 되돌아와 Z-score가 청산 기준(exitZ)을 넘거나 손절 Z-score에 닿으면 팔아요.',
    cautionRegime: '하락 추세 초기에는 Z-score가 낮은 상태에서 더 깊게 이탈할 수 있어요.',
  },
  ibs_reversion: {
    title: 'P1 IBS 단기 반전',
    buyWhen: '상승 추세 중 당일 고저 폭의 하단(낮은 IBS)에서 마감할 때 단기 과매도 반전을 노려 매수해요.',
    sellWhen: '종가가 고점 부근(높은 IBS)으로 회복하거나 최대 보유 기간이 지나면 청산해요.',
    cautionRegime: '악재를 동반한 추세 이탈 음봉에서는 단기 반전 없이 추가 하락이 이어질 수 있어요.',
  },
  ensemble: {
    title: '다중 알파 앙상블 (Ensemble)',
    buyWhen: '구성 서브 알파들의 가중 투표 합산 점수가 진입 임계값을 넘고 레짐 배수가 양수일 때 매수해요.',
    sellWhen: '구성 알파의 반대 투표가 임계값을 넘거나 레짐 배수가 0이 되면 청산해요.',
    cautionRegime: '서로 다른 알파 신호가 충돌하는 횡보 구간에서는 합산 점수가 중립에 머무릅니다.',
  },
};

const PORTFOLIO_SUMMARY_GUIDE: Record<
  PortfolioRule['kind'],
  { buyWhen: string; sellWhen: string; cautionRegime: string }
> = {
  dual_momentum: {
    buyWhen: '리밸런싱일 기준 관측 수익률이 양수(> 0)인 위험 자산 중 1위 종목에 100% 집중 배분해요.',
    sellWhen: '모든 위험 자산 모멘텀이 0 이하이면 안전자산(또는 현금)으로 100% 대피해요.',
    cautionRegime: '급반등·급락이 교차하는 장에서는 리밸런싱 주기 사이에 추세가 뒤바뀔 수 있어요.',
  },
  faber_gtaa: {
    buyWhen: '리밸런싱일 종가가 이동평균선 위에 있는 위험 자산에만 1/N 균등 비중을 배분해요.',
    sellWhen: '이동평균선 이하로 내려간 위험 자산의 비중 합계는 안전자산(또는 현금)으로 돌립니다.',
    cautionRegime: '이동평균선 부근 등락이 반복되는 횡보장에서는 빈번한 비중 교체가 발생해요.',
  },
  krx_sector_rs: {
    buyWhen: '양의 수익률과 52주/관측 고점 대비 90% 이상 유지 조건을 만족하는 상위 K개 섹터에 균등(상한 제한) 배분해요.',
    sellWhen: '적격 자산이 없거나 상한 적용 후 남은 잔여 비중은 안전자산(또는 현금)으로 대피해요.',
    cautionRegime: '동일 업종 ETF가 중복 편입되면 분산 효과가 약해질 수 있어요.',
  },
  clenow_momentum: {
    buyWhen: '추세 SMA를 상회하고 로그 회귀 기울기×결정계수(252βR²)가 양수인 상위 K개 자산에 ATR 역변동성 비중을 배분해요.',
    sellWhen: '조건을 만족하는 자산이 없거나 위험예산 배분 후 잔여 비중은 안전자산으로 돌립니다.',
    cautionRegime: '추세 급반전 시 리밸런싱 주기 전까지 기존 보유 비중이 유지됩니다.',
  },
  price_regime: {
    buyWhen: '대표 위험 자산(위험 1)이 추세 SMA 위이고 연변동성이 한도 이하일 때 위험선호(100%), 초과 시 경계 노출(%)로 배분해요.',
    sellWhen: '위험 자산 1이 추세 SMA 이하로 내려가면 위험회피(0%)로 전환해 안전자산(또는 현금)으로 방어해요.',
    cautionRegime: '기준 자산 1의 가격·변동성에만 의존하므로 종목 간 상대 강도 차이는 반영하지 않아요.',
  },
};

function clampText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatWon(value: number): string {
  return `${Math.round(value).toLocaleString('ko-KR')}원`;
}

function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '미확인';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

function isLegacySingleRule(signal: SignalSpec): signal is LegacySingleSignalSpec {
  return (
    !isPortfolioSignal(signal) &&
    signal.kind !== 'ts_momentum' &&
    signal.kind !== 'zscore_reversion' &&
    signal.kind !== 'ibs_reversion' &&
    signal.kind !== 'ensemble'
  );
}

function describeParamImpact(signal: SignalSpec, overlay?: ExitOverlay): string {
  const parts: string[] = [];
  switch (signal.kind) {
    case 'volatility_breakout':
      parts.push(
        signal.useAdaptiveNoise
          ? `적응형 노이즈(${signal.noiseLookback}일)`
          : `돌파 계수 k=${signal.k}`,
        `추세 SMA ${signal.trendMaPeriod}봉`,
        `${signal.holdDays}일 보유 청산`,
      );
      break;
    case 'ma_crossover':
      parts.push(
        `${signal.maType.toUpperCase()} ${signal.fast}/${signal.slow}봉`,
        signal.regimePeriod ? `장기 필터 ${signal.regimePeriod}봉` : '장기 필터 없음',
        signal.minRelativeVolume ? `거래량 ${signal.minRelativeVolume}배+` : '거래량 필터 없음',
      );
      break;
    case 'donchian_breakout':
      parts.push(
        `진입 고가 ${signal.entryLookback}봉 · 청산 저가 ${signal.exitLookback}봉`,
        `거래량 ${signal.volumeMultiplier}배+`,
      );
      break;
    case 'rsi2_pullback':
      parts.push(
        `RSI(${signal.rsiPeriod}) ≤ ${signal.oversoldThreshold}`,
        `장기 SMA ${signal.longTrendMa} · 단기 ${signal.exitShortMa}`,
      );
      break;
    case 'macd_momentum':
      parts.push(
        `MACD(${signal.fastPeriod}/${signal.slowPeriod}/${signal.signalPeriod})`,
        signal.requireZeroLineAbove ? '0선 위 필터 켜짐' : '0선 필터 끔',
      );
      break;
    case 'adx_dmi_trend':
      parts.push(`DI ${signal.diPeriod}봉`, `ADX ≥ ${signal.adxThreshold}`);
      break;
    case 'bollinger_squeeze':
      parts.push(
        `BB(${signal.period}, ${signal.stdDevMultiplier}σ)`,
        `수축 ${signal.squeezeLookback}봉 하위 ${signal.squeezePercentile}%`,
      );
      break;
    case 'ttm_squeeze':
      parts.push(`기간 ${signal.period}봉`, `BB ${signal.bbMult}σ / KC ${signal.kcMult}×ATR`);
      break;
    case 'bollinger_percent_b':
      parts.push(
        `BB(${signal.bbPeriod}, ${signal.bbStdDev}σ)`,
        `RSI(${signal.rsiPeriod}) ≤ ${signal.rsiOversold}`,
        `청산 %B ≥ ${signal.exitPercentB}`,
      );
      break;
    case 'low_volume_pullback':
      parts.push(
        `눌림 ${signal.pullbackDays}봉 · 거래량 ≤ ${signal.maxVolumeRatio}배`,
        `추세 SMA ${signal.trendFastMa}/${signal.trendSlowMa}`,
      );
      break;
    case 'disparity_reversion':
      parts.push(
        `SMA ${signal.maPeriod}봉`,
        `매수 ≤ ${signal.buyDisparity}% / 매도 ≥ ${signal.sellDisparity}%`,
        `손절 -${signal.stopLossPct}%`,
      );
      break;
    case 'ts_momentum':
      parts.push(
        `관측 ${signal.lookbackDays}일(skip ${signal.skipDays})`,
        `목표 연변동성 ${signal.targetAnnualVolPct}%`,
      );
      break;
    case 'zscore_reversion':
      parts.push(
        `Z-score(${signal.lookback}) 진입 ≤ -${signal.entryZ} / 청산 ≥ ${signal.exitZ}`,
        `추세 SMA ${signal.trendMaPeriod}`,
      );
      break;
    case 'ibs_reversion':
      parts.push(
        `IBS 진입 ≤ ${signal.entryIbs} / 청산 ≥ ${signal.exitIbs}`,
        `추세 SMA ${signal.trendMaPeriod} · 최대 ${signal.maxHoldDays}일`,
      );
      break;
    case 'ensemble':
      parts.push(
        `서브 알파 ${signal.members.length}종 합산 임계값 ${signal.threshold}`,
        signal.regimeWeighting?.enabled ? '4분면 레짐 가중 켜짐' : '고정 가중치',
      );
      break;
    case 'dual_momentum':
      parts.push(`모멘텀 ${signal.lookbackDays}봉`, `리밸런싱 ${signal.rebalanceDays}봉`);
      break;
    case 'faber_gtaa':
      parts.push(`추세 SMA ${signal.smaPeriod}봉`, `리밸런싱 ${signal.rebalanceDays}봉`);
      break;
    case 'krx_sector_rs':
      parts.push(
        `상대강도 ${signal.rsLookbackDays}봉 · 상위 ${signal.topK}종`,
        `상한 ${signal.maxWeightPct}% · 리밸런싱 ${signal.rebalanceDays}봉`,
      );
      break;
    case 'clenow_momentum':
      parts.push(
        `회귀 ${signal.regressionDays}봉 · ATR(${signal.atrPeriod})`,
        `상위 ${signal.topK}종 · 리밸런싱 ${signal.rebalanceDays}봉`,
      );
      break;
    case 'price_regime':
      parts.push(
        `판정 SMA ${signal.trendSmaPeriod}봉 · 연변동성 ≤ ${signal.maxAnnualVolPct}%`,
        `경계 노출 ${signal.cautionExposurePct}% · 리밸런싱 ${signal.rebalanceDays}봉`,
      );
      break;
  }

  if (overlay?.chandelier) {
    parts.push(`샹들리에 ATR(${overlay.chandelier.atrPeriod})×${overlay.chandelier.atrMultiplier}`);
  }
  if (overlay?.volatilityParity) {
    parts.push(`변동성 패리티 목표 ${overlay.volatilityParity.targetAnnualVolPct}%`);
  }
  return parts.join(' · ');
}

function describeGuardrailSummary(
  overlay?: ExitOverlay,
  risk?: RiskPolicyGenome,
  sizing?: SizingSpec,
): string {
  const tags: string[] = [];
  if (sizing) {
    if (sizing.kind === 'vol_target') {
      tags.push(`사이징: 변동성 타깃 ${sizing.targetAnnualVolPct}%`);
    } else if (sizing.kind === 'atr_risk') {
      tags.push(`사이징: ATR 위험예산 ${sizing.riskPerTradeBps}bp`);
    } else if (sizing.kind === 'fixed_fraction') {
      tags.push(`사이징: 고정 ${(sizing.fraction * 100).toFixed(0)}%`);
    } else if (sizing.kind === 'fractional_kelly') {
      tags.push(`사이징: 축소 켈리 λ=${sizing.lambda}`);
    } else {
      tags.push('사이징: 전액 투입');
    }
  }
  if (overlay?.chandelier) {
    tags.push(`추적손절 ATR(${overlay.chandelier.atrPeriod})×${overlay.chandelier.atrMultiplier}`);
  }
  if (overlay?.volatilityParity) {
    tags.push(`변동성 비중 최대 ${overlay.volatilityParity.maxAllocationPct}%`);
  }
  if (risk) {
    if (risk.unconstrained || risk.rules.length === 0) {
      tags.push('리스크 가드레일: 무제한(U)');
    } else {
      tags.push(`적응형 가드레일 ${risk.rules.length}종 적용`);
    }
  }
  return tags.length > 0 ? tags.join(' · ') : '기본 규칙 단독 적용';
}

/** 20종 전체 전략의 애널리스트 요약 가이드(매수·매도·주의·파라미터 영향)를 반환한다. */
export function getStrategyAnalystSummary(
  signal: SignalSpec,
  overlay?: ExitOverlay,
  risk?: RiskPolicyGenome,
  sizing?: SizingSpec,
): StrategyAnalystSummary {
  if (isPortfolioRule(signal)) {
    const g = PORTFOLIO_SUMMARY_GUIDE[signal.kind];
    return {
      title: PORTFOLIO_CATALOG[signal.kind].title,
      buyWhen: g.buyWhen,
      sellWhen: g.sellWhen,
      cautionRegime: g.cautionRegime,
      paramImpact: describeParamImpact(signal),
      guardrailSummary: describeGuardrailSummary(undefined, risk, sizing),
    };
  }
  if (isLegacySingleRule(signal)) {
    const g = STRATEGY_CATALOG[signal.kind];
    return {
      title: g.title,
      buyWhen: g.buyWhen,
      sellWhen: g.sellWhen,
      cautionRegime: g.cautionRegime,
      paramImpact: describeParamImpact(signal, overlay),
      guardrailSummary: describeGuardrailSummary(overlay, risk, sizing),
    };
  }
  const g = P1_AND_ENSEMBLE_GUIDE[signal.kind];
  return {
    title: g.title,
    buyWhen: g.buyWhen,
    sellWhen: g.sellWhen,
    cautionRegime: g.cautionRegime,
    paramImpact: describeParamImpact(signal, overlay),
    guardrailSummary: describeGuardrailSummary(overlay, risk, sizing),
  };
}

interface GuardrailOverrides {
  stopPcts: number[];
  chandeliers: Array<{ atrPeriod: number; atrMultiplier: number }>;
  stopAtrs: Array<{ atrPeriod: number; atrMult: number }>;
  maxBarsList: number[];
}

function resolveGuardrailParam(
  raw: unknown,
  fallback: number,
  min: number,
  integer = false,
): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const normalized = integer ? Math.round(num) : num;
  return Math.max(min, normalized);
}

function extractGuardrailOverrides(risk?: RiskPolicyGenome): GuardrailOverrides {
  const empty: GuardrailOverrides = {
    stopPcts: [],
    chandeliers: [],
    stopAtrs: [],
    maxBarsList: [],
  };
  if (!risk || risk.unconstrained) {
    return empty;
  }

  for (const r of risk.rules) {
    if (r.kind === 'stop_pct') {
      empty.stopPcts.push(resolveGuardrailParam(r.params.pct, 5, 0.5));
    } else if (r.kind === 'trailing_chandelier') {
      empty.chandeliers.push({
        atrPeriod: resolveGuardrailParam(r.params.atrPeriod, 14, 5, true),
        atrMultiplier: resolveGuardrailParam(r.params.atrMultiplier, 3, 1),
      });
    } else if (r.kind === 'stop_atr') {
      empty.stopAtrs.push({
        atrPeriod: resolveGuardrailParam(r.params.atrPeriod, 14, 5, true),
        atrMult: resolveGuardrailParam(r.params.atrMult, 2, 0.5),
      });
    } else if (r.kind === 'time_stop') {
      empty.maxBarsList.push(resolveGuardrailParam(r.params.maxBars, 20, 1, true));
    }
  }
  return empty;
}

/**
 * 보유 포지션에 대한 청산형 가드레일(trailing_chandelier, stop_pct, stop_atr, time_stop)을
 * `shared/quant/simulator.ts`와 동일한 순서·독립 평가 규칙으로 검사한다.
 */
function evaluateGuardrailExits(params: {
  bars: readonly ChartBarDto[];
  evalBarIdx: number;
  barsHeld: number;
  activeHolding: { entryPrice: number; highest: number; trailStop?: number };
  guardOverrides: GuardrailOverrides;
  checkChandelier: boolean;
}): string | null {
  const { bars, evalBarIdx, barsHeld, activeHolding, guardOverrides, checkChandelier } = params;
  const curClose = bars[evalBarIdx]?.close;
  if (curClose === undefined || !Number.isFinite(curClose)) return null;

  if (checkChandelier) {
    for (const chand of guardOverrides.chandeliers) {
      if (evalBarIdx + 1 >= chand.atrPeriod) {
        const atrVal = atr(bars.slice(0, evalBarIdx + 1), chand.atrPeriod);
        if (Number.isFinite(atrVal)) {
          const candidateStop = activeHolding.highest - chand.atrMultiplier * atrVal;
          activeHolding.trailStop = Math.max(activeHolding.trailStop ?? -Infinity, candidateStop);
          if (curClose <= activeHolding.trailStop) {
            return '샹들리에 추적 손절선 도달';
          }
        }
      }
    }
  }

  for (const stopPct of guardOverrides.stopPcts) {
    if (activeHolding.entryPrice > 0 && curClose <= activeHolding.entryPrice * (1 - stopPct / 100)) {
      return `비율 손절(-${stopPct}%) 도달`;
    }
  }

  for (const stopAtr of guardOverrides.stopAtrs) {
    if (evalBarIdx + 1 >= stopAtr.atrPeriod && activeHolding.entryPrice > 0) {
      const atrVal = atr(bars.slice(0, evalBarIdx + 1), stopAtr.atrPeriod);
      if (Number.isFinite(atrVal)) {
        const stopLevel = activeHolding.entryPrice - stopAtr.atrMult * atrVal;
        if (curClose <= stopLevel) {
          return `ATR 손절(${stopAtr.atrMult}×ATR · ${formatWon(stopLevel)}) 도달`;
        }
      }
    }
  }

  for (const maxBars of guardOverrides.maxBarsList) {
    if (barsHeld >= maxBars) {
      return `최대 보유 기간(${maxBars}봉) 만료`;
    }
  }

  return null;
}

function computeChandelierStopSeries(
  bars: readonly ChartBarDto[],
  atrPeriod: number,
  atrMultiplier: number,
  entryIdx: number,
  exitIdx: number,
): AnalystChartPoint[] {
  const pts: AnalystChartPoint[] = [];
  if (entryIdx < 0 || bars.length < atrPeriod) return pts;
  const end = exitIdx >= entryIdx ? exitIdx : bars.length - 1;
  let highest = -Infinity;
  let prevTrail = -Infinity;
  for (let i = entryIdx; i <= end; i++) {
    highest = Math.max(highest, bars[i]!.high);
    if (i + 1 < atrPeriod) continue;
    const atrVal = atr(bars.slice(0, i + 1), atrPeriod);
    if (!Number.isFinite(atrVal)) continue;
    const trail = Math.max(prevTrail, highest - atrMultiplier * atrVal);
    prevTrail = trail;
    if (trail > 0) {
      pts.push({ time: compactDateToBusinessDay(bars[i]!.date), value: trail });
    }
  }
  return pts;
}

function computeVolParityGuide(
  bars: readonly ChartBarDto[],
  overlay?: ExitOverlay,
): number | null {
  const vp = overlay?.volatilityParity;
  if (!vp || bars.length <= vp.volLookback) return null;
  const recent = bars.slice(-(vp.volLookback + 1));
  const rets: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1]!.close;
    const cur = recent[i]!.close;
    if (prev > 0) rets.push(cur / prev - 1);
  }
  if (rets.length === 0) return null;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length;
  const annVol = Math.sqrt(variance) * Math.sqrt(252) * 100;
  if (!Number.isFinite(annVol) || annVol <= 0) return vp.maxAllocationPct;
  return Math.min(vp.maxAllocationPct, Math.max(5, (vp.targetAnnualVolPct / annVol) * 100));
}

/**
 * 단일 전략 15종(운영 단일 11종 + 연구 P1 알파 3종 + 앙상블 1종)에 대해
 * 실제 `strategy-rules.ts` / `quant/signals.ts` 수식을 직접 실행한
 * `SingleSymbolAnalystChartModel` (`analyst-chart/v1`)을 생성한다.
 */
export function buildStrategyAnalystChart(
  input: BuildStrategyAnalystChartInput,
): SingleSymbolAnalystChartModel {
  const { signal, overlay, risk, sizing, sourceMode } = input;
  const summary = getStrategyAnalystSummary(signal, overlay, risk, sizing);

  const scenario =
    sourceMode === 'textbook_synthetic' || !input.bars
      ? generateSingleStrategyScenario(signal, overlay)
      : null;

  const bars: readonly ChartBarDto[] =
    sourceMode === 'local_preview' ? (input.bars ?? []) : (scenario?.bars ?? []);
  const code = input.code ?? scenario?.code ?? 'PREVIEW';
  const name = input.name ?? scenario?.name ?? summary.title;

  const candles: AnalystChartCandle[] = bars.map(b => ({
    time: compactDateToBusinessDay(b.date),
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
  }));

  const guardOverrides = extractGuardrailOverrides(risk);
  const firstChandelier = guardOverrides.chandeliers[0] ?? null;
  const effectiveOverlay: ExitOverlay | undefined =
    overlay || firstChandelier
      ? {
          ...overlay,
          ...(firstChandelier && !overlay?.chandelier
            ? { chandelier: firstChandelier }
            : {}),
        }
      : undefined;

  const isLegacy = isLegacySingleRule(signal);
  const requiredWarmup = isLegacy ? warmup(signal, effectiveOverlay) : signalWarmup(signal);

  const trades: SimulatedTradeEvent[] = [];
  const holdingSegments: Array<{
    entryIdx: number;
    exitIdx: number;
    entryPrice: number;
    exitPrice: number;
  }> = [];

  const ensembleScorePoints: AnalystChartPoint[] = [];
  let ensembleLatestBreakdown = '';
  let latestDecisionReason = '매매 조건 관찰 중';
  let activeHolding:
    | {
        entryIdx: number;
        entryPrice: number;
        barsHeld: number;
        trailStop?: number;
        highest: number;
      }
    | null = null;

  if (bars.length > 0) {
    if (isLegacy) {
      const ruleBars: RuleBar[] = bars.map(b => ({
        date: b.date,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      }));
      if (signal.kind === 'volatility_breakout') {
        // server/engine.ts backtestRules와 동일 규격:
        // 당일 시가+k*전일변동폭 목표가 돌파 시 당일 진입, 청산은 익일 이후 prior 평가 + 시가 체결
        for (let i = 0; i < ruleBars.length; i++) {
          const prior = ruleBars.slice(0, i);
          const curBar = ruleBars[i]!;
          const curTime = candles[i]!.time;
          const holdingState: Holding | undefined = activeHolding
            ? {
                barsHeld: i - activeHolding.entryIdx,
                entryPrice: activeHolding.entryPrice,
                trailStop: activeHolding.trailStop,
              }
            : undefined;

          const target: number | undefined =
            !holdingState && i >= requiredWarmup ? breakoutEntry(prior, curBar, signal) : undefined;
          if (target !== undefined && Number.isFinite(target)) {
            activeHolding = {
              entryIdx: i,
              entryPrice: target,
              barsHeld: 0,
              highest: curBar.high ?? target,
            };
            trades.push({
              barIndex: i,
              time: curTime,
              side: 'buy',
              price: target,
              reason: `전일 변동폭 기준 당일 목표가(${formatWon(target)}) 상향 돌파`,
            });
            latestDecisionReason = `목표가 돌파 진입 (${formatWon(target)})`;
            continue;
          }

          const evalRes = evaluateClose(prior, signal, holdingState, effectiveOverlay);
          if (activeHolding && evalRes.trailStop !== undefined) {
            activeHolding.trailStop = evalRes.trailStop;
          }
          latestDecisionReason = evalRes.reason;

          const guardrailExitReason =
            activeHolding && i > activeHolding.entryIdx && prior.length > 0
              ? evaluateGuardrailExits({
                  bars,
                  evalBarIdx: i - 1,
                  barsHeld: i - activeHolding.entryIdx,
                  activeHolding,
                  guardOverrides,
                  checkChandelier: false,
                })
              : null;

          if (activeHolding && (evalRes.signal === 'sell' || guardrailExitReason !== null)) {
            const exitPrice = curBar.open ?? curBar.close;
            const reason = guardrailExitReason ?? evalRes.reason;
            trades.push({
              barIndex: i,
              time: curTime,
              side: 'sell',
              price: exitPrice,
              reason,
            });
            holdingSegments.push({
              entryIdx: activeHolding.entryIdx,
              exitIdx: i,
              entryPrice: activeHolding.entryPrice,
              exitPrice,
            });
            activeHolding = null;
          } else if (activeHolding) {
            activeHolding.barsHeld = i - activeHolding.entryIdx;
            activeHolding.highest = Math.max(activeHolding.highest, curBar.high ?? curBar.close);
          }
        }
      } else {
        for (let i = 0; i < ruleBars.length; i++) {
          const prefix = ruleBars.slice(0, i + 1);
          const curBar = ruleBars[i]!;
          const curTime = candles[i]!.time;

          if (activeHolding) {
            activeHolding.barsHeld += 1;
            activeHolding.highest = Math.max(activeHolding.highest, curBar.high ?? curBar.close);
          }

          const holdingState: Holding | undefined = activeHolding
            ? {
                barsHeld: activeHolding.barsHeld,
                entryPrice: activeHolding.entryPrice,
                trailStop: activeHolding.trailStop,
              }
            : undefined;

          const evalRes = evaluateClose(prefix, signal, holdingState, effectiveOverlay);
          if (activeHolding && evalRes.trailStop !== undefined) {
            activeHolding.trailStop = evalRes.trailStop;
          }
          latestDecisionReason = evalRes.reason;

          // 연구 가드레일(stop_pct, stop_atr, time_stop) 독립 평가
          const guardrailExitReason = activeHolding
            ? evaluateGuardrailExits({
                bars,
                evalBarIdx: i,
                barsHeld: activeHolding.barsHeld,
                activeHolding,
                guardOverrides,
                checkChandelier: false,
              })
            : null;

          if (activeHolding && (evalRes.signal === 'sell' || guardrailExitReason !== null)) {
            const reason = guardrailExitReason ?? evalRes.reason;
            trades.push({
              barIndex: i,
              time: curTime,
              side: 'sell',
              price: curBar.close,
              reason,
            });
            holdingSegments.push({
              entryIdx: activeHolding.entryIdx,
              exitIdx: i,
              entryPrice: activeHolding.entryPrice,
              exitPrice: curBar.close,
            });
            activeHolding = null;
          } else if (!activeHolding && evalRes.signal === 'buy') {
            activeHolding = {
              entryIdx: i,
              entryPrice: curBar.close,
              barsHeld: 0,
              highest: curBar.high ?? curBar.close,
            };
            trades.push({
              barIndex: i,
              time: curTime,
              side: 'buy',
              price: curBar.close,
              reason: evalRes.reason,
            });
          }
        }
      }
    } else {
      // P1 알파 3종 + 앙상블 1종: shared/quant/signals.ts 단일 진실 원천 직접 실행
      const cache = createAssetIndicatorCache({
        code,
        bars: bars.map(b => ({
          date: b.date,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
        })),
      });

      for (let t = 0; t < bars.length; t++) {
        const curBar = bars[t]!;
        const curTime = candles[t]!.time;
        if (activeHolding) {
          activeHolding.barsHeld += 1;
          activeHolding.highest = Math.max(activeHolding.highest, curBar.high);
        }

        const decision = evaluateSingleSignalAt(
          cache,
          t,
          signal,
          activeHolding
            ? { barsHeld: activeHolding.barsHeld, entryPrice: activeHolding.entryPrice }
            : undefined,
        );
        latestDecisionReason = decision.reason;

        // 앙상블은 각 봉의 투표 점수 시계열 및 서브신호별 기여 내역 추출
        if (signal.kind === 'ensemble' && t + 1 >= requiredWarmup) {
          let score = 0;
          const contribParts: string[] = [];
          for (const member of signal.members) {
            if (isPortfolioSignal(member.signal)) continue;
            const d = evaluateSingleSignalAt(
              cache,
              t,
              member.signal,
              activeHolding
                ? { barsHeld: activeHolding.barsHeld, entryPrice: activeHolding.entryPrice }
                : undefined,
            );
            let contrib = 0;
            let stateText = '관망';
            if (d.kind === 'target') {
              if (d.sideHint === 'sell' || d.targetWeight <= 0) {
                contrib = -member.weight;
                stateText = '매도';
              } else {
                contrib = member.weight * d.targetWeight;
                stateText = '매수';
              }
            }
            score += contrib;
            contribParts.push(
              `${getStrategyTagLabel(member.signal.kind)}(${(member.weight * 100).toFixed(0)}%, ${stateText})`,
            );
          }
          ensembleLatestBreakdown = contribParts.join(' · ');
          ensembleScorePoints.push({
            time: curTime,
            value: Number(score.toFixed(3)),
            color: score >= 0 ? KRX_CHART_COLORS.upFill : KRX_CHART_COLORS.downFill,
          });
        }

        // 가드레일 손절·추적손절·시간청산 독립 평가
        const guardrailSell = activeHolding
          ? evaluateGuardrailExits({
              bars,
              evalBarIdx: t,
              barsHeld: activeHolding.barsHeld,
              activeHolding,
              guardOverrides,
              checkChandelier: true,
            })
          : null;

        if (
          activeHolding &&
          (guardrailSell !== null ||
            (decision.kind === 'target' &&
              (decision.sideHint === 'sell' || decision.targetWeight <= 0)))
        ) {
          const reason = guardrailSell ?? decision.reason;
          trades.push({
            barIndex: t,
            time: curTime,
            side: 'sell',
            price: curBar.close,
            reason,
          });
          holdingSegments.push({
            entryIdx: activeHolding.entryIdx,
            exitIdx: t,
            entryPrice: activeHolding.entryPrice,
            exitPrice: curBar.close,
          });
          activeHolding = null;
        } else if (
          !activeHolding &&
          decision.kind === 'target' &&
          decision.sideHint !== 'sell' &&
          decision.targetWeight > 0
        ) {
          activeHolding = {
            entryIdx: t,
            entryPrice: curBar.close,
            barsHeld: 0,
            highest: curBar.high,
          };
          trades.push({
            barIndex: t,
            time: curTime,
            side: 'buy',
            price: curBar.close,
            reason: decision.reason,
          });
        }
      }
    }
  }

  // 지표 시계열 조립 (단일 진실 원천)
  const firstMemberSig = signal.kind === 'ensemble' ? signal.members[0]?.signal : undefined;
  const indicatorStrategyKey =
    signal.kind === 'ensemble'
      ? (firstMemberSig?.kind ?? 'ma_crossover')
      : signal.kind;
  const indicatorRule: StrategyRule | P1SignalSpec =
    signal.kind === 'ensemble'
      ? (firstMemberSig && !isPortfolioSignal(firstMemberSig)
          ? firstMemberSig
          : STRATEGY_CATALOG.ma_crossover.presets.basic)
      : signal;

  const { priceSeries, oscillatorSeries, squeezeActiveTimes } =
    bars.length > 0
      ? buildStrategyIndicatorSeries(
          bars,
          [
            {
              family: '일반',
              strategyKey: indicatorStrategyKey,
              detail: summary.title,
              raw: summary.title,
            },
          ],
          indicatorRule,
        )
      : { priceSeries: [], oscillatorSeries: [], squeezeActiveTimes: [] };

  const volumeSeries = bars.length > 0 ? buildVolumeLineSeries(bars, true) : [];
  const finalOscSeries: AnalystChartLineSeries[] =
    signal.kind === 'ensemble' && ensembleScorePoints.length > 0
      ? [
          {
            id: 'ensemble-score',
            label: '앙상블 가중 투표 점수',
            pane: 'oscillator',
            kind: 'histogram',
            color: KRX_CHART_COLORS.teal,
            points: ensembleScorePoints,
          },
        ]
      : oscillatorSeries;

  // 샹들리에 추적손절 시계열 오버레이 (포지션 보유 구간 존재 시)
  const firstBuy = trades.find(t => t.side === 'buy') ?? null;
  const firstSellAfterBuy = firstBuy
    ? trades.find(t => t.side === 'sell' && t.barIndex > firstBuy.barIndex) ?? null
    : null;
  const extraPriceSeries: AnalystChartLineSeries[] = [];
  const chandCfg = effectiveOverlay?.chandelier;
  if (chandCfg && firstBuy) {
    const chandPts = computeChandelierStopSeries(
      bars,
      chandCfg.atrPeriod,
      chandCfg.atrMultiplier,
      firstBuy.barIndex,
      firstSellAfterBuy?.barIndex ?? bars.length - 1,
    );
    if (chandPts.length > 0) {
      extraPriceSeries.push({
        id: 'chandelier-trail-line',
        label: `샹들리에 추적손절(${chandCfg.atrPeriod}·×${chandCfg.atrMultiplier})`,
        pane: 'price',
        color: KRX_CHART_COLORS.indigo,
        lineStyle: 'dotted',
        lineWidth: 2,
        points: chandPts,
      });
    }
  }

  const lineSeries: AnalystChartLineSeries[] = [
    ...priceSeries,
    ...extraPriceSeries,
    ...volumeSeries,
    ...finalOscSeries,
  ];

  // 매수·매도 마커
  const markers: AnalystChartMarker[] = trades.map((t, idx) => ({
    id: `sim-trade-${idx}-${t.side}`,
    time: t.time,
    position: t.side === 'buy' ? 'belowBar' : 'aboveBar',
    shape: t.side === 'buy' ? 'arrowUp' : 'arrowDown',
    color: t.side === 'buy' ? KRX_CHART_COLORS.up : KRX_CHART_COLORS.down,
    text: clampText(
      `${t.side === 'buy' ? '매수' : '매도'} ${formatWon(t.price)}`,
      80,
    ),
    side: t.side,
    price: t.price,
    qty: 1,
  }));

  // 가격 기준선 (진입·고정손절·샹들리에·익절 목표)
  const priceLines: AnalystChartPriceLine[] = [];
  const lastClose = bars.at(-1)?.close ?? null;
  const refEntry = firstBuy?.price ?? lastClose;

  if (firstBuy) {
    priceLines.push({
      id: 'sim-entry',
      price: firstBuy.price,
      label: '진입 가격',
      color: KRX_CHART_COLORS.teal,
      lineStyle: 'dashed',
      role: 'entry',
    });
  }

  let stopPrice: number | null = null;
  const primaryStopPct = guardOverrides.stopPcts[0] ?? null;
  const primaryStopAtr = guardOverrides.stopAtrs[0] ?? null;
  if (refEntry !== null) {
    if (signal.kind === 'disparity_reversion') {
      stopPrice = refEntry * (1 - signal.stopLossPct / 100);
    } else if (primaryStopPct !== null) {
      stopPrice = refEntry * (1 - primaryStopPct / 100);
    } else if (primaryStopAtr !== null && bars.length >= primaryStopAtr.atrPeriod) {
      const atrVal = atr(bars, primaryStopAtr.atrPeriod);
      if (Number.isFinite(atrVal)) {
        const rawLevel = refEntry - primaryStopAtr.atrMult * atrVal;
        if (rawLevel > 0) stopPrice = rawLevel;
      }
    }
  }
  if (stopPrice !== null && stopPrice > 0) {
    priceLines.push({
      id: 'sim-stop',
      price: stopPrice,
      label: '고정 손절선',
      color: KRX_CHART_COLORS.down,
      lineStyle: 'dashed',
      role: 'stop_loss',
    });
  }

  const chandelierStopPrice =
    extraPriceSeries[0]?.points.at(-1)?.value ?? activeHolding?.trailStop ?? null;
  if (chandelierStopPrice !== null && chandelierStopPrice > 0) {
    priceLines.push({
      id: 'sim-chandelier',
      price: chandelierStopPrice,
      label: '샹들리에 추적손절',
      color: KRX_CHART_COLORS.indigo,
      lineStyle: 'dotted',
      role: 'chandelier_stop',
    });
  }

  if (firstSellAfterBuy) {
    priceLines.push({
      id: 'sim-exit',
      price: firstSellAfterBuy.price,
      label: '청산 기준',
      color: KRX_CHART_COLORS.up,
      lineStyle: 'dashed',
      role: 'take_profit',
    });
  }

  // 구간 음영 존
  const zones: AnalystChartZone[] = [];
  if (squeezeActiveTimes.length >= 2) {
    zones.push({
      id: 'sim-squeeze-zone',
      startTime: squeezeActiveTimes[0]!,
      endTime: squeezeActiveTimes.at(-1)!,
      label: '변동성 수축 구간',
      tone: 'squeeze',
      calloutStep: 1,
    });
  }
  const firstSegment = holdingSegments[0] ?? (activeHolding ? {
    entryIdx: activeHolding.entryIdx,
    exitIdx: bars.length - 1,
    entryPrice: activeHolding.entryPrice,
    exitPrice: bars.at(-1)!.close,
  } : null);
  if (firstSegment && candles[firstSegment.entryIdx] && candles[firstSegment.exitIdx]) {
    const isProfit = firstSegment.exitPrice >= firstSegment.entryPrice;
    zones.push({
      id: 'sim-holding-zone',
      startTime: candles[firstSegment.entryIdx]!.time,
      endTime: candles[firstSegment.exitIdx]!.time,
      label: isProfit ? '보유 수익 구간' : '보유 손실 구간',
      tone: isProfit ? 'holding_profit' : 'holding_loss',
      calloutStep: firstBuy ? 1 : undefined,
    });
  }
  if (scenario) {
    zones.push({
      id: 'sim-caution-zone',
      startTime: scenario.cautionWindow.startTime,
      endTime: scenario.cautionWindow.endTime,
      label: clampText(scenario.cautionWindow.headline, 40),
      tone: 'caution',
      calloutStep: firstBuy ? (firstSellAfterBuy ? 3 : 2) : 1,
    });
  }

  // 말풍선(①②③④) & 단계별 브리핑 카드
  const callouts: AnalystChartCallout[] = [];
  const briefingSteps: AnalystChartBriefingStep[] = [];
  const volParityWeight = computeVolParityGuide(bars, effectiveOverlay);

  if (bars.length < requiredWarmup) {
    const fallbackTime = candles.at(-1)?.time ?? '2026-12-09';
    const fallbackPrice = candles.at(-1)?.close ?? 50_000;
    const msg = `현재 설정(최소 ${requiredWarmup}봉 필요) 대비 데이터가 ${bars.length}봉으로 부족해 매수/매도 신호를 아직 계산할 수 없습니다.`;
    if (candles.length > 0) {
      callouts.push({
        step: 1,
        id: 'sim-callout-warmup',
        time: fallbackTime,
        price: fallbackPrice,
        shortLabel: '① 준비 봉 부족',
        headline: clampText(`워밍업 ${requiredWarmup}봉 필요 (현재 ${bars.length}봉)`, 160),
        detail: clampText(msg, 600),
        tone: 'watch',
        anchor: 'above',
      });
    }
    briefingSteps.push({
      step: 1,
      title: `워밍업 기간 부족 (최소 ${requiredWarmup}봉 필요)`,
      summary: msg,
      metricBadge: `${bars.length}/${requiredWarmup}봉`,
      tone: 'watch',
      targetTime: candles.length > 0 ? fallbackTime : undefined,
      targetPrice: candles.length > 0 ? fallbackPrice : undefined,
    });
  } else if (trades.length === 0) {
    // 조건 미충족/신호 0건 시 친절한 한국어 진단 (크래시 0건)
    const lastCandle = candles.at(-1)!;
    const latestOsc = finalOscSeries[0]?.points.at(-1);
    const oscText = latestOsc ? ` (${finalOscSeries[0]!.label}: ${latestOsc.value.toFixed(2)})` : '';
    const emptyMsg = `현재 설정(${summary.paramImpact})에서는 조회 구간(${bars.length}봉) 동안 매수 조건이 아직 충족되지 않았습니다.${oscText} 최근 상태: ${latestDecisionReason}`;
    callouts.push({
      step: 1,
      id: 'sim-callout-nosignal',
      time: lastCandle.time,
      price: lastCandle.close,
      shortLabel: '① 조건 미충족',
      headline: clampText(`${summary.title} 매수 대기 중`, 160),
      detail: clampText(emptyMsg, 600),
      tone: 'watch',
      anchor: 'above',
    });
    briefingSteps.push({
      step: 1,
      title: '현재 파라미터 기준 진입 조건 미충족',
      summary: clampText(emptyMsg, 600),
      metricBadge: '신호 0건 · 관망',
      tone: 'watch',
      targetTime: lastCandle.time,
      targetPrice: lastCandle.close,
    });
  } else {
    let nextStep = 1;
    if (firstBuy) {
      callouts.push({
        step: nextStep,
        id: 'sim-callout-buy',
        time: firstBuy.time,
        price: firstBuy.price,
        shortLabel: '① 매수 타점',
        headline: clampText(firstBuy.reason, 160),
        detail: clampText(
          `${firstBuy.time} ${formatWon(firstBuy.price)} 기준 "${firstBuy.reason}" 조건이 충족되어 진입 타점이 포착되었습니다.`,
          600,
        ),
        tone: 'buy',
        anchor: 'below',
      });
      briefingSteps.push({
        step: nextStep,
        title: clampText(`매수 진입 · ${formatWon(firstBuy.price)}`, 120),
        summary: clampText(
          `${firstBuy.time} ${formatWon(firstBuy.price)}에서 ${firstBuy.reason} 조건이 확인되었습니다. 차트 상단 지표선과 매수 화살표에서 진입 구간을 확인할 수 있습니다.` +
            (ensembleLatestBreakdown ? ` [서브신호 기여: ${ensembleLatestBreakdown}]` : ''),
          600,
        ),
        metricBadge: firstBuy.time,
        tone: 'buy',
        targetTime: firstBuy.time,
        targetPrice: firstBuy.price,
        zoneId: zones.find(z => z.id === 'sim-holding-zone')?.id,
      });
      nextStep += 1;
    }

    if (firstSegment && firstSellAfterBuy) {
      const pctDiff = ((firstSellAfterBuy.price - firstBuy!.price) / firstBuy!.price) * 100;
      callouts.push({
        step: nextStep,
        id: 'sim-callout-sell',
        time: firstSellAfterBuy.time,
        price: firstSellAfterBuy.price,
        shortLabel: `${nextStep === 2 ? '②' : '③'} 매도 청산`,
        headline: clampText(firstSellAfterBuy.reason, 160),
        detail: clampText(
          `${firstSellAfterBuy.time} ${formatWon(firstSellAfterBuy.price)}에서 청산 조건이 발동했습니다 (구간 변동 ${formatPct(pctDiff)}).`,
          600,
        ),
        tone: 'sell',
        anchor: 'above',
      });
      briefingSteps.push({
        step: nextStep,
        title: clampText(`매도 청산 · ${formatWon(firstSellAfterBuy.price)}`, 120),
        summary: clampText(
          `${firstSellAfterBuy.time} ${formatWon(firstSellAfterBuy.price)}에서 ${firstSellAfterBuy.reason} 조건으로 청산이 확정되었습니다 (구간 변동 ${formatPct(pctDiff)}).`,
          600,
        ),
        metricBadge: formatPct(pctDiff),
        tone: 'sell',
        targetTime: firstSellAfterBuy.time,
        targetPrice: firstSellAfterBuy.price,
        zoneId: 'sim-holding-zone',
      });
      nextStep += 1;
    }

    if (scenario) {
      const cautionIdx = Math.min(
        candles.length - 1,
        Math.max(0, candles.findIndex(c => c.time >= scenario.cautionWindow.startTime) + 1),
      );
      const cautionCandle = candles[cautionIdx] ?? candles.at(-1)!;
      callouts.push({
        step: nextStep,
        id: 'sim-callout-caution',
        time: cautionCandle.time,
        price: cautionCandle.high,
        shortLabel: `${nextStep === 2 ? '②' : nextStep === 3 ? '③' : '④'} 주의 장세`,
        headline: clampText(scenario.cautionWindow.headline, 160),
        detail: clampText(scenario.cautionWindow.detail, 600),
        tone: 'caution',
        anchor: 'above',
      });
      briefingSteps.push({
        step: nextStep,
        title: clampText(`주의할 장세 · ${scenario.cautionWindow.headline}`, 120),
        summary: clampText(scenario.cautionWindow.detail, 600),
        metricBadge: '속임수 경계',
        tone: 'caution',
        targetTime: cautionCandle.time,
        targetPrice: cautionCandle.high,
        zoneId: 'sim-caution-zone',
      });
      nextStep += 1;
    }

    const lastCandle = candles.at(-1)!;
    briefingSteps.push({
      step: nextStep,
      title: '현재 파라미터 및 방어 설정 영향',
      summary: clampText(
        `${summary.paramImpact}. ${summary.guardrailSummary}` +
          (volParityWeight !== null
            ? ` (변동성 패리티 권장 비중 약 ${volParityWeight.toFixed(0)}%)`
            : ''),
        600,
      ),
      metricBadge:
        volParityWeight !== null
          ? `권장 비중 ${volParityWeight.toFixed(0)}%`
          : `매매 ${trades.length}건`,
      tone: 'defense',
      targetTime: lastCandle.time,
      targetPrice: lastCandle.close,
    });
  }

  const effectiveStop =
    stopPrice !== null && chandelierStopPrice !== null
      ? Math.max(stopPrice, chandelierStopPrice)
      : stopPrice ?? chandelierStopPrice;
  const takeProfitPrice = firstSellAfterBuy?.price ?? null;
  const distEntry =
    lastClose !== null && firstBuy ? ((lastClose - firstBuy.price) / firstBuy.price) * 100 : null;
  const distStop =
    lastClose !== null && effectiveStop && effectiveStop > 0
      ? ((lastClose - effectiveStop) / effectiveStop) * 100
      : null;
  const distTp =
    lastClose !== null && takeProfitPrice && lastClose > 0
      ? ((takeProfitPrice - lastClose) / lastClose) * 100
      : null;

  const strategyTags = [
    getStrategyTagLabel(signal.kind),
    ...(effectiveOverlay?.chandelier ? ['샹들리에 추적손절'] : []),
    ...(effectiveOverlay?.volatilityParity
      ? [`변동성 패리티${volParityWeight !== null ? ` ~${volParityWeight.toFixed(0)}%` : ''}`]
      : []),
    ...(risk && !risk.unconstrained && risk.rules.length > 0
      ? [`가드레일 ${risk.rules.length}종`]
      : []),
  ].map(t => clampText(t, 80));

  const diagnosis: AnalystChartPositionDiagnosis = {
    stageLabel:
      sourceMode === 'textbook_synthetic'
        ? '원리 도해 시뮬레이션'
        : bars.length < requiredWarmup
          ? '워밍업 봉 부족'
          : trades.length > 0
            ? `실종목 타점 ${trades.length}건`
            : '조건 미충족 · 관망',
    headline: clampText(
      `${summary.title} · ${trades.length > 0 ? `매수 ${trades.filter(t => t.side === 'buy').length}회 · 매도 ${trades.filter(t => t.side === 'sell').length}회 포착` : '현재 구간 신호 0건 (관망)'}`,
      240,
    ),
    currentPrice: lastClose,
    entryTriggerPrice: firstBuy?.price ?? null,
    avgEntryPrice: firstBuy?.price ?? null,
    stopPrice,
    chandelierStopPrice,
    effectiveStopPrice: effectiveStop,
    takeProfitPrice,
    distanceToEntryPct: distEntry,
    distanceToStopPct: distStop,
    distanceToTakeProfitPct: distTp,
    riskRewardRatio:
      firstBuy && takeProfitPrice && effectiveStop && firstBuy.price > effectiveStop && takeProfitPrice > firstBuy.price
        ? (takeProfitPrice - firstBuy.price) / (firstBuy.price - effectiveStop)
        : null,
    strategyTags,
  };

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'single_symbol',
    code,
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
    positionDiagnosis: diagnosis,
  };
}

/**
 * 다종목 자산배분 5종(`dual_momentum`, `faber_gtaa`, `krx_sector_rs`, `clenow_momentum`, `price_regime`)에 대해
 * `shared/portfolio-rules.ts`의 `targetWeights()` / `portfolioWarmup()`을 직접 호출해
 * `MultiAssetAllocationAnalystChartModel` (`analyst-chart/v1`)을 생성한다.
 */
export function buildPortfolioAnalystChart(
  input: BuildPortfolioAnalystChartInput,
): MultiAssetAllocationAnalystChartModel {
  const { rule, sourceMode, assetNames: customNames, barsByCode: rawBarsByCode } = input;
  const catalogTitle = PORTFOLIO_CATALOG[rule.kind].title;
  const warmupBars = portfolioWarmup(rule);

  const scenario =
    sourceMode === 'textbook_synthetic' || !rawBarsByCode
      ? generatePortfolioTextbookScenario(rule)
      : null;

  const assetNames: Record<string, string> = {
    ...(scenario?.assetNames ?? {}),
    ...(customNames ?? {}),
  };

  const sourceBarsByCode: Record<string, readonly ChartBarDto[]> =
    sourceMode === 'local_preview' ? (rawBarsByCode ?? {}) : (scenario?.barsByCode ?? {});

  const requiredCodes = portfolioCodes(rule);
  const missingCodes = requiredCodes.filter(c => (sourceBarsByCode[c]?.length ?? 0) === 0);

  // 공통 거래일 교집합 계산 (엄격 오름차순)
  let commonDates: string[] = [];
  if (missingCodes.length === 0) {
    const sets = requiredCodes.map(
      code => new Set((sourceBarsByCode[code] ?? []).map(b => b.date)),
    );
    const firstBars = [...(sourceBarsByCode[requiredCodes[0]!] ?? [])].sort((a, b) =>
      a.date.localeCompare(b.date),
    );
    commonDates = firstBars
      .map(b => b.date)
      .filter(d => sets.every(s => s.has(d)));
  }

  const alignedByCode = new Map<string, ChartBarDto[]>();
  if (commonDates.length > 0) {
    const commonSet = new Set(commonDates);
    for (const code of requiredCodes) {
      const map = new Map<string, ChartBarDto>();
      for (const bar of sourceBarsByCode[code] ?? []) {
        if (commonSet.has(bar.date)) map.set(bar.date, bar);
      }
      alignedByCode.set(
        code,
        commonDates.map(d => map.get(d)!),
      );
    }
  }

  const bizDates = commonDates.map(compactDateToBusinessDay);
  const multiLegSeries = requiredCodes.map((code, idx) => {
    const bars = alignedByCode.get(code) ?? [];
    const baseClose = bars[0]?.close ?? 1;
    const isSafe = code === rule.safeAsset;
    return {
      code,
      name: clampText(assetNames[code] ?? (isSafe ? `${code} (안전자산)` : code), 100),
      color: isSafe ? KRX_CHART_COLORS.down : PORTFOLIO_COLORS[idx % PORTFOLIO_COLORS.length]!,
      normalizedValues: bars.map((b, bIdx) => ({
        time: bizDates[bIdx]!,
        value: Number(((b.close / baseClose) * 100).toFixed(2)),
      })),
    };
  });

  // 워밍업 부족 또는 미수집 안내 (크래시 0건)
  if (missingCodes.length > 0 || commonDates.length <= warmupBars) {
    const reasonMsg =
      missingCodes.length > 0
        ? `선택한 바스켓 중 ${missingCodes.join(', ')}의 로컬 저장 일봉이 부족해 공통 거래일을 정렬할 수 없습니다.`
        : `공통 거래일(${commonDates.length}봉)이 ${catalogTitle} 최소 필요 봉(${warmupBars + 1}봉)보다 부족합니다.`;
    return {
      schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
      kind: 'multi_asset_allocation',
      sourceMode,
      title: clampText(
        sourceMode === 'textbook_synthetic'
          ? `${catalogTitle} 원리 도해`
          : `${catalogTitle} 실제 바스켓 미리보기`,
        160,
      ),
      dates: bizDates,
      multiLegSeries,
      weightSteps: [],
      callouts:
        bizDates.length > 0
          ? [
              {
                step: 1,
                id: 'pf-callout-insufficient',
                time: bizDates.at(-1)!,
                price: multiLegSeries[0]?.normalizedValues.at(-1)?.value ?? 100,
                shortLabel: '① 공통 봉 부족',
                headline: clampText(`공통 거래일 ${commonDates.length}봉 / 최소 ${warmupBars + 1}봉 필요`, 160),
                detail: clampText(reasonMsg, 600),
                tone: 'watch',
                anchor: 'above',
              },
            ]
          : [],
      briefingSteps: [
        {
          step: 1,
          title: '공통 거래일 · 워밍업 확인 필요',
          summary: clampText(reasonMsg, 600),
          metricBadge: `${commonDates.length}/${warmupBars + 1}봉`,
          tone: 'watch',
          targetTime: bizDates.at(-1),
          targetPrice: multiLegSeries[0]?.normalizedValues.at(-1)?.value,
        },
      ],
    };
  }

  // shared/portfolio-rules.ts targetWeights() 직접 호출
  const legs = requiredCodes.map(code => ({
    code,
    bars: (alignedByCode.get(code) ?? []).map(b => ({
      high: b.high,
      low: b.low,
      close: b.close,
    })),
  }));

  const weightSteps: MultiAssetAllocationAnalystChartModel['weightSteps'] = [];
  for (let i = warmupBars; i < commonDates.length; i++) {
    if ((i - warmupBars) % rule.rebalanceDays !== 0) continue;
    const res = targetWeights(legs, i - 1, rule);
    const weights: Array<{ code: string; name: string; weight: number }> = [];
    let sum = 0;
    for (const code of requiredCodes) {
      const w = Math.max(0, Math.min(1, Number((res.weights[code] ?? 0).toFixed(4))));
      sum += w;
      weights.push({
        code,
        name: clampText(assetNames[code] ?? code, 100),
        weight: w,
      });
    }
    if (!rule.safeAsset && sum < 0.999) {
      weights.push({
        code: 'CASH',
        name: '현금 대피',
        weight: Math.max(0, Math.min(1, Number((1 - sum).toFixed(4)))),
      });
    }
    weightSteps.push({
      date: bizDates[i]!,
      signalDate: bizDates[i - 1],
      reason: clampText(res.reason, 240),
      weights,
    });
  }

  // 대표 비중 전환 시점 최대 4개 추출하여 말풍선(①②③④) + 브리핑 카드 생성
  const keyIndices: number[] = [];
  if (weightSteps.length > 0) {
    keyIndices.push(0);
    for (let idx = 1; idx < weightSteps.length; idx++) {
      const prev = weightSteps[idx - 1]!;
      const cur = weightSteps[idx]!;
      const changed = cur.weights.some((w, wIdx) => Math.abs(w.weight - (prev.weights[wIdx]?.weight ?? 0)) >= 0.05);
      if (changed && keyIndices.length < 4) {
        keyIndices.push(idx);
      }
    }
    const lastIdx = weightSteps.length - 1;
    if (!keyIndices.includes(lastIdx) && keyIndices.length < 4) {
      keyIndices.push(lastIdx);
    }
  }

  const callouts: AnalystChartCallout[] = [];
  const briefingSteps: AnalystChartBriefingStep[] = [];
  const stepSymbols = ['①', '②', '③', '④'];

  for (const [kIdx, wsIdx] of keyIndices.entries()) {
    const stepNum = kIdx + 1;
    const ws = weightSteps[wsIdx]!;
    const topAlloc = [...ws.weights].sort((a, b) => b.weight - a.weight)[0];
    const legForTop =
      multiLegSeries.find(l => l.code === topAlloc?.code) ?? multiLegSeries[0];
    const pointVal =
      legForTop?.normalizedValues.find(p => p.time === ws.date)?.value ?? 100;
    const allocText = ws.weights
      .filter(w => w.weight >= 0.01)
      .map(w => `${w.name} ${(w.weight * 100).toFixed(0)}%`)
      .join(' · ');

    const isSafeTop = topAlloc?.code === rule.safeAsset || topAlloc?.code === 'CASH';
    const tone: AnalystChartCallout['tone'] = isSafeTop ? 'defense' : 'buy';

    callouts.push({
      step: stepNum,
      id: `pf-callout-${stepNum}`,
      time: ws.date,
      price: Math.max(1, pointVal),
      shortLabel: clampText(
        `${stepSymbols[kIdx] ?? `${stepNum}.`} ${isSafeTop ? '안전자산 방어' : topAlloc?.name ?? '비중 조정'}`,
        60,
      ),
      headline: clampText(ws.reason, 160),
      detail: clampText(`${ws.date} 리밸런싱 배분: ${allocText}`, 600),
      tone,
      anchor: kIdx % 2 === 0 ? 'above' : 'below',
    });

    briefingSteps.push({
      step: stepNum,
      title: clampText(`리밸런싱 #${wsIdx + 1} (${ws.date}) · ${ws.reason}`, 120),
      summary: clampText(`목표 비중: ${allocText}`, 600),
      metricBadge: topAlloc ? `${topAlloc.code} ${(topAlloc.weight * 100).toFixed(0)}%` : undefined,
      tone,
      targetTime: ws.date,
      targetPrice: Math.max(1, pointVal),
    });
  }

  return {
    schemaVersion: ANALYST_CHART_SCHEMA_VERSION,
    kind: 'multi_asset_allocation',
    sourceMode,
    title: clampText(
      sourceMode === 'textbook_synthetic'
        ? `${catalogTitle} 원리 도해`
        : `${catalogTitle} 실제 바스켓 미리보기`,
      160,
    ),
    dates: bizDates,
    multiLegSeries,
    weightSteps,
    callouts,
    briefingSteps,
  };
}
