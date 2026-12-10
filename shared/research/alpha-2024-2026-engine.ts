/**
 * 2024-2026 다중자산·양방향·앙상블 알파 리서치 결정론적 시뮬레이션·호가·세금·시점무결성 엔진.
 *
 * 핵심 불변식:
 * 1. 기기 시계(`Date.now`, `new Date`) 호출 0건: 모든 날짜 연산은 순수 정수 달력 산술(`ymdToEpochDays`)로 수행한다.
 * 2. 미래 참조(Look-ahead Bias) 0.00%:
 *    - 거래일 인덱스 `t`(`evalDate = T_t`) 장 시작 전 의사결정 컨텍스트는 오직 `[0 .. t-1]` 확정 봉만 읽을 수 있으며,
 *      `idx >= t` 접근 시 즉시 `LookAheadViolationError` 예외를 던진다.
 *    - FRED `SP500`, `NASDAQCOM`, `VIXCLS`는 `obs.date < T_t` 최신치(`u_{-1}`)만 참조하고,
 *      연준 H.15 `DGS10`은 1영업일 공표 지연 때문에 `obs.date < T_t` 최신 1영업일(`u_{-1}`)을 건너뛰고 `u_{-2}` 이하만 참조한다.
 *    - 일봉 기반 장중 돌파(`intradayBreakoutSlots`)는 장 시작 전(`09:00 KST`) 각 슬롯에 사전 배정된 현금 예산을 고정 잠금하며,
 *      미체결 슬롯의 현금을 당일 체결된 다른 종목에 사후 재배정하는 행위를 원천 차단한다.
 * 3. 현실적 마찰비용 및 현물 계좌 제약:
 *    - KRX ETF `5원` 호가 단위 불리한 방향 라운딩(매수 올림 `ceil`, 매도 내림 `floor`), 편도 수수료 `2 bps`,
 *      편도 슬리피지 `5 / 10 / 15 bps`, 정수 좌수(`Math.floor`), 매 단계 `cash >= 0` 엄격 유지.
 * 4. 세금 회계 3모드 지원:
 *    - `pretax`: 마찰비용 전액 차감 세전 순수익률
 *    - `general_15_4`: 국내 순수 주식형(`kr_equity_exempt`) `0%`, 기타 ETF(`dividend_income_15_4`) 매도 차익 발생 건마다
 *      즉시 `15.4%` 배당소득세 원천징수 차감(손실 상계 없음)
 *    - `isa_9_9`: 과세 대상 ETF 연간 순손익 통산 후 비과세 한도(기본 200만 원) 초과분에 `9.9%` 분리과세 차감
 */
import { ymdToEpochDays } from '../../src/pages/williams-research-engine.ts';
import type { MacroObservation } from '../macro-history.ts';
import type {
  AlignedAssetSeries,
  AnnualPeriodMetrics,
  BacktestCostAndTaxConfig,
  CapacityAuditSummary,
  CompletedRoundTripStat,
  DailyEquityPoint,
  ExecutedTradeRecord,
  MacroSeriesMap,
  MonthlyReturnCell,
  PointInTimeMacroSnapshot,
  PortfolioSimulationResult,
  ResearchDailyBar,
  StrategyTierScope,
  TerminalSettlementReason,
} from './alpha-2024-2026-types.ts';
import type {
  EtfTaxCategory,
  ResearchInstrumentKind,
} from './alpha-2024-2026-universe.ts';

const FLOAT_CLEAN_SCALE = 1e8;
const MACRO_MAX_STALE_CALENDAR_DAYS = 14;

export class LookAheadViolationError extends Error {
  constructor(message: string) {
    super(`LOOK_AHEAD_VIOLATION: ${message}`);
    this.name = 'LookAheadViolationError';
  }
}

/** 값을 `[min, max]` 범위로 클램프한다. */
export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * KRX 유가증권·코스닥 통합 보통주 가격대별 호가 단위(`2023-01-25` 시행 KRX 표준 호가표).
 */
export function krxStockTickStep(price: number): number {
  if (price < 2_000) return 1;
  if (price < 5_000) return 5;
  if (price < 20_000) return 10;
  if (price < 50_000) return 50;
  if (price < 200_000) return 100;
  if (price < 500_000) return 500;
  return 1_000;
}

export function krxInstrumentTickStep(
  price: number,
  instrumentKind: ResearchInstrumentKind = 'etf',
): number {
  if (instrumentKind === 'stock') {
    return krxStockTickStep(price);
  }
  return price >= 2_000 ? 5 : 1;
}

/**
 * KRX ETF 호가 단위(`>= 2,000원: 5원`, `< 2,000원: 1원`) 매수 불리 방향(올림) 보정.
 */
export function applyEtfTickCeil(rawPrice: number): number {
  return applyKrxTickCeil(rawPrice, 'etf');
}

/**
 * KRX ETF 호가 단위(`>= 2,000원: 5원`, `< 2,000원: 1원`) 매도 불리 방향(내림) 보정.
 */
export function applyEtfTickFloor(rawPrice: number): number {
  return applyKrxTickFloor(rawPrice, 'etf');
}

/** KRX 증권 유형별(`etf` 또는 `stock`) 호가 단위 매수 불리 방향(올림) 보정. */
export function applyKrxTickCeil(
  rawPrice: number,
  instrumentKind: ResearchInstrumentKind = 'etf',
): number {
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
    throw new Error(`유효하지 않은 매수 가격입니다: ${String(rawPrice)}`);
  }
  const cleaned = Math.round(rawPrice * FLOAT_CLEAN_SCALE) / FLOAT_CLEAN_SCALE;
  const step = krxInstrumentTickStep(cleaned, instrumentKind);
  return Math.ceil(cleaned / step) * step;
}

/** KRX 증권 유형별(`etf` 또는 `stock`) 호가 단위 매도 불리 방향(내림) 보정. */
export function applyKrxTickFloor(
  rawPrice: number,
  instrumentKind: ResearchInstrumentKind = 'etf',
): number {
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
    throw new Error(`유효하지 않은 매도 가격입니다: ${String(rawPrice)}`);
  }
  const cleaned = Math.round(rawPrice * FLOAT_CLEAN_SCALE) / FLOAT_CLEAN_SCALE;
  const step = krxInstrumentTickStep(cleaned, instrumentKind);
  return Math.max(1, Math.floor(cleaned / step) * step);
}

/** 매수 기준가에 슬리피지(`+slippageBps`)와 불리한 호가 올림을 순서대로 적용한 실행 단가를 반환한다. */
export function computeAdverseBuyExecPrice(
  refPrice: number,
  slippageBps: number,
  adverseTickRounding: boolean,
  instrumentKind: ResearchInstrumentKind = 'etf',
): number {
  const slipped = refPrice * (1 + Math.max(0, slippageBps) / 10_000);
  return adverseTickRounding ? applyKrxTickCeil(slipped, instrumentKind) : slipped;
}

/** 매도 기준가에 슬리피지(`-slippageBps`)와 불리한 호가 내림을 순서대로 적용한 실행 단가를 반환한다. */
export function computeAdverseSellExecPrice(
  refPrice: number,
  slippageBps: number,
  adverseTickRounding: boolean,
  instrumentKind: ResearchInstrumentKind = 'etf',
): number {
  const slipped = Math.max(1, refPrice * (1 - Math.max(0, slippageBps) / 10_000));
  return adverseTickRounding ? applyKrxTickFloor(slipped, instrumentKind) : slipped;
}

/** 해당 일봉이 거래정지(`open === 0` 또는 `volume === 0`)가 아닌 정상 체결 가능 봉인지 판정한다. */
export function isTradableDailyBar(
  bar: ResearchDailyBar | null | undefined,
): bar is ResearchDailyBar {
  return Boolean(
    bar &&
      bar.open > 0 &&
      bar.high > 0 &&
      bar.low > 0 &&
      bar.close > 0 &&
      bar.volume > 0,
  );
}

/**
 * 현금 비음수(`cash >= 0`) 및 목표 예산(`budgetWon`) 상한을 엄격히 지키는 최대 정수 매수 좌수와 수수료를 계산한다.
 */
export function computeSafeIntegerBuyQty(
  availableCashWon: number,
  budgetWon: number,
  buyExecPrice: number,
  feeBps: number,
): { qty: number; feeWon: number; totalOutflowWon: number } {
  const cap = Math.floor(Math.min(availableCashWon, budgetWon));
  if (!Number.isFinite(cap) || cap <= 0 || !Number.isFinite(buyExecPrice) || buyExecPrice <= 0) {
    return { qty: 0, feeWon: 0, totalOutflowWon: 0 };
  }
  const safeFee = Math.max(0, feeBps);
  let qty = Math.floor(cap / (buyExecPrice * (1 + safeFee / 10_000)));
  while (qty > 0) {
    const notional = qty * buyExecPrice;
    const feeWon = Math.round((notional * safeFee) / 10_000);
    const totalOutflowWon = notional + feeWon;
    if (totalOutflowWon <= cap && totalOutflowWon <= availableCashWon) {
      return { qty, feeWon, totalOutflowWon };
    }
    qty -= 1;
  }
  return { qty: 0, feeWon: 0, totalOutflowWon: 0 };
}

/**
 * 현물계좌(`cash >= 0`) 합법적 1x/2x 연속 변동성 타기팅 비중 보간기.
 * - `L = clamp(targetVolPct / realizedVolPct, 0, maxLeverage)`
 * - `L <= 1` (또는 2x 종목 미허용/부재): `weight1x = L`, `weight2x = 0` (`현금 = 1 - L`)
 * - `1 < L <= 2` (2x 쌍 존재 및 허용 시): `weight1x = 2 - L`, `weight2x = L - 1` (`합계 = 1.0`, 유효 노출 = `L`)
 */
export function interpolateSpot1x2xWeights(params: {
  targetAnnualVolPct: number;
  realizedAnnualVolPct: number;
  allow2x: boolean;
  has2xPair: boolean;
  maxLeverage?: number;
}): { effectiveLeverage: number; weight1x: number; weight2x: number } {
  const { targetAnnualVolPct, realizedAnnualVolPct, allow2x, has2xPair } = params;
  if (
    !Number.isFinite(targetAnnualVolPct) ||
    targetAnnualVolPct <= 0 ||
    !Number.isFinite(realizedAnnualVolPct) ||
    realizedAnnualVolPct <= 1e-6
  ) {
    return { effectiveLeverage: 0, weight1x: 0, weight2x: 0 };
  }
  const cap = allow2x && has2xPair ? clampNumber(params.maxLeverage ?? 2.0, 0, 2.0) : 1.0;
  const effectiveLeverage = clampNumber(targetAnnualVolPct / realizedAnnualVolPct, 0, cap);
  if (effectiveLeverage <= 1.0 || !allow2x || !has2xPair) {
    const w1 = Math.min(1.0, effectiveLeverage);
    return { effectiveLeverage: w1, weight1x: w1, weight2x: 0 };
  }
  const weight2x = effectiveLeverage - 1.0;
  const weight1x = 2.0 - effectiveLeverage;
  return { effectiveLeverage, weight1x, weight2x };
}

/** 오름차순 정렬된 관측 배열에서 `item.date < targetDate`인 마지막 인덱스를 이진 탐색으로 반환한다. */
export function findLastMacroIndexStrictlyBefore(
  obs: readonly MacroObservation[],
  targetDate: string,
): number {
  let lo = 0;
  let hi = obs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (obs[mid].date < targetDate) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo - 1;
}

function macroSmaAt(obs: readonly MacroObservation[], endIdxInclusive: number, period: number): number | null {
  if (endIdxInclusive + 1 < period || period <= 0) return null;
  let sum = 0;
  for (let i = endIdxInclusive - period + 1; i <= endIdxInclusive; i++) {
    sum += obs[i].value;
  }
  return sum / period;
}

/**
 * 한국 거래일 `evalDate`(`'YYYYMMDD'`) 아침 `09:00 KST` 장전 기준 Point-in-Time 거시 스냅샷을 구성한다.
 * - `SP500`, `NASDAQCOM`, `VIXCLS`: `obs.date < evalDate`인 최신 확정치(`idx`) 참조.
 * - `DGS10`: 연준 H.15 1영업일 공표 지연으로 인해 `obs.date < evalDate` 최신치(`lastBefore`)를 건너뛰고
 *   `lastBefore - 1` (`<= T-2`)만 참조한다.
 */
export function buildPointInTimeMacroSnapshot(
  macro: MacroSeriesMap,
  evalDate: string,
): PointInTimeMacroSnapshot {
  const evalEpoch = ymdToEpochDays(evalDate);
  const isFresh = (obs: MacroObservation | null): boolean =>
    obs !== null && evalEpoch - ymdToEpochDays(obs.date) <= MACRO_MAX_STALE_CALENDAR_DAYS;

  const spxArr = macro.SP500 ?? [];
  const spxIdx = findLastMacroIndexStrictlyBefore(spxArr, evalDate);
  const spxCand = spxIdx >= 0 ? spxArr[spxIdx] : null;
  const spxLatest = isFresh(spxCand) ? spxCand : null;
  const spxPrev = spxLatest && spxIdx >= 1 ? spxArr[spxIdx - 1] : null;
  const spxSma20 = spxLatest ? macroSmaAt(spxArr, spxIdx, 20) : null;
  const spxRet20Pct =
    spxLatest && spxIdx >= 20 && spxArr[spxIdx - 20].value > 0
      ? (spxLatest.value / spxArr[spxIdx - 20].value - 1) * 100
      : null;

  const ndxArr = macro.NASDAQCOM ?? [];
  const ndxIdx = findLastMacroIndexStrictlyBefore(ndxArr, evalDate);
  const ndxCand = ndxIdx >= 0 ? ndxArr[ndxIdx] : null;
  const ndxLatest = isFresh(ndxCand) ? ndxCand : null;
  const ndxPrev = ndxLatest && ndxIdx >= 1 ? ndxArr[ndxIdx - 1] : null;
  const ndxRet20Pct =
    ndxLatest && ndxIdx >= 20 && ndxArr[ndxIdx - 20].value > 0
      ? (ndxLatest.value / ndxArr[ndxIdx - 20].value - 1) * 100
      : null;

  const vixArr = macro.VIXCLS ?? [];
  const vixIdx = findLastMacroIndexStrictlyBefore(vixArr, evalDate);
  const vixCand = vixIdx >= 0 ? vixArr[vixIdx] : null;
  const vixLatest = isFresh(vixCand) ? vixCand : null;
  const vixPrev = vixLatest && vixIdx >= 1 ? vixArr[vixIdx - 1] : null;
  const vixSma20 = vixLatest ? macroSmaAt(vixArr, vixIdx, 20) : null;

  const dgsArr = macro.DGS10 ?? [];
  const dgsLastBefore = findLastMacroIndexStrictlyBefore(dgsArr, evalDate);
  const dgs10SkippedUnpublishedDate = dgsLastBefore >= 0 ? dgsArr[dgsLastBefore].date : null;
  const dgsLagIdx = dgsLastBefore - 1; // H.15 1영업일 지연 강제 적용 (<= T-2)
  const dgsCand = dgsLagIdx >= 0 ? dgsArr[dgsLagIdx] : null;
  const dgs10Latest = isFresh(dgsCand) ? dgsCand : null;
  const dgs10Prev = dgs10Latest && dgsLagIdx >= 1 ? dgsArr[dgsLagIdx - 1] : null;
  const dgs10Change20PctPt =
    dgs10Latest && dgsLagIdx >= 20 ? dgs10Latest.value - dgsArr[dgsLagIdx - 20].value : null;

  return {
    evalDate,
    spxLatest,
    spxPrev,
    spxSma20,
    spxRet20Pct,
    ndxLatest,
    ndxPrev,
    ndxRet20Pct,
    vixLatest,
    vixPrev,
    vixSma20,
    dgs10Latest,
    dgs10Prev,
    dgs10SkippedUnpublishedDate,
    dgs10Change20PctPt,
  };
}

// ============================================================================
// Point-in-Time History View & Technical Indicators (Strictly `< dayIndex`)
// ============================================================================

/**
 * 거래일 인덱스 `dayIndex`(`t`)에서 오직 `0 .. dayIndex - 1` 확정 과거 봉만 노출하는 방탄 히스토리 뷰.
 * `idx >= dayIndex` 참조 시도 시 즉시 `LookAheadViolationError`를 던진다.
 */
export class PointInTimeAssetHistory {
  readonly code: string;
  private readonly alignedBars: readonly (ResearchDailyBar | null)[];
  readonly endExclusive: number;

  constructor(series: AlignedAssetSeries, dayIndex: number) {
    if (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex > series.alignedBars.length) {
      throw new Error(`유효하지 않은 dayIndex: ${dayIndex}`);
    }
    this.code = series.spec.code;
    this.alignedBars = series.alignedBars;
    this.endExclusive = dayIndex;
  }

  /** `0 <= idx < endExclusive` 범위의 확정 봉을 반환한다 (`idx >= endExclusive`이면 즉시 예외). */
  barAt(idx: number): ResearchDailyBar | null {
    if (idx >= this.endExclusive) {
      throw new LookAheadViolationError(
        `종목 ${this.code}에서 현재 거래일 인덱스(${this.endExclusive}) 이상의 미래/당일 봉(idx=${idx}) 참조가 차단되었습니다.`,
      );
    }
    if (idx < 0) return null;
    return this.alignedBars[idx] ?? null;
  }

  /** 직전 거래일(`t - 1`) 확정 봉을 반환한다. */
  prevBar(): ResearchDailyBar | null {
    return this.endExclusive >= 1 ? this.barAt(this.endExclusive - 1) : null;
  }

  /** 직전 `count`개 거래일(`[t - count .. t - 1]`)이 모두 결측 없이 존재하는지 확인한다. */
  hasCompleteBars(count: number): boolean {
    if (count <= 0) return true;
    if (this.endExclusive < count) return false;
    for (let i = this.endExclusive - count; i < this.endExclusive; i++) {
      if (this.barAt(i) === null) return false;
    }
    return true;
  }

  /** 직전 `period`개 확정 종가의 단순이동평균(SMA)을 반환한다. */
  smaClose(period: number): number | null {
    if (period <= 0 || !this.hasCompleteBars(period)) return null;
    let sum = 0;
    for (let i = this.endExclusive - period; i < this.endExclusive; i++) {
      sum += this.barAt(i)!.close;
    }
    return sum / period;
  }

  /** `lookback` 거래일 누적 수익률(`(Close[t-1] / Close[t-1-lookback] - 1) * 100`, %)을 반환한다. */
  returnPct(lookback: number): number | null {
    if (lookback <= 0 || this.endExclusive < lookback + 1) return null;
    const latest = this.barAt(this.endExclusive - 1);
    const anchor = this.barAt(this.endExclusive - 1 - lookback);
    if (!latest || !anchor || anchor.close <= 0) return null;
    return (latest.close / anchor.close - 1) * 100;
  }

  /** 직전 `lookback`개 일간 종가 수익률의 연환산 실현 변동성(`%`, 표본 표준편차 * sqrt(252))을 반환한다. */
  realizedAnnualVolPct(lookback: number): number | null {
    if (lookback < 2 || !this.hasCompleteBars(lookback + 1)) return null;
    const start = this.endExclusive - lookback;
    let sum = 0;
    const rets: number[] = [];
    for (let i = start; i < this.endExclusive; i++) {
      const prev = this.barAt(i - 1)!;
      const cur = this.barAt(i)!;
      const r = cur.close / prev.close - 1;
      rets.push(r);
      sum += r;
    }
    const mean = sum / lookback;
    let sq = 0;
    for (const r of rets) {
      const d = r - mean;
      sq += d * d;
    }
    const std = Math.sqrt(Math.max(0, sq / (lookback - 1)));
    return std * Math.sqrt(252) * 100;
  }

  /** 직전 `lookback`개 일간 음(-)의 수익률 기반 연환산 하방 변동성(`%`, Sortino 분모용)을 반환한다. */
  downsideAnnualVolPct(lookback: number, floorPct = 8.0): number | null {
    if (lookback < 2 || !this.hasCompleteBars(lookback + 1)) return null;
    const start = this.endExclusive - lookback;
    let sqDown = 0;
    for (let i = start; i < this.endExclusive; i++) {
      const prev = this.barAt(i - 1)!;
      const cur = this.barAt(i)!;
      const r = cur.close / prev.close - 1;
      if (r < 0) sqDown += r * r;
    }
    const downStd = Math.sqrt(sqDown / lookback) * Math.sqrt(252) * 100;
    return Math.max(floorPct, downStd);
  }

  /** 직전 `period`일 평균 True Range(ATR)를 반환한다. */
  atr(period: number): number | null {
    if (period <= 0 || !this.hasCompleteBars(period + 1)) return null;
    let sum = 0;
    for (let i = this.endExclusive - period; i < this.endExclusive; i++) {
      const cur = this.barAt(i)!;
      const prev = this.barAt(i - 1)!;
      const tr = Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close),
      );
      sum += tr;
    }
    return sum / period;
  }

  /** 직전 `period`일 최고가(`max(high)`)를 반환한다. */
  highestHigh(period: number): number | null {
    if (period <= 0 || !this.hasCompleteBars(period)) return null;
    let hi = -Infinity;
    for (let i = this.endExclusive - period; i < this.endExclusive; i++) {
      hi = Math.max(hi, this.barAt(i)!.high);
    }
    return hi;
  }

  /** 직전 `period`일 최저가(`min(low)`)를 반환한다. */
  lowestLow(period: number): number | null {
    if (period <= 0 || !this.hasCompleteBars(period)) return null;
    let lo = Infinity;
    for (let i = this.endExclusive - period; i < this.endExclusive; i++) {
      lo = Math.min(lo, this.barAt(i)!.low);
    }
    return lo;
  }

  /** 직전 `period`일 최고 종가(`max(close)`)를 반환한다. */
  highestClose(period: number): number | null {
    if (period <= 0 || !this.hasCompleteBars(period)) return null;
    let hi = -Infinity;
    for (let i = this.endExclusive - period; i < this.endExclusive; i++) {
      hi = Math.max(hi, this.barAt(i)!.close);
    }
    return hi;
  }

  /** Wilder 평활 방식의 `RSI(period)`(`0 ~ 100`)를 반환한다 (워밍업 `max(period * 6, 30)`봉 사용). */
  rsi(period: number): number | null {
    const warmup = Math.max(period * 6, 30);
    if (period <= 0 || !this.hasCompleteBars(warmup + 1)) return null;
    const start = this.endExclusive - warmup;
    let avgGain = 0;
    let avgLoss = 0;
    for (let i = start; i < start + period; i++) {
      const diff = this.barAt(i)!.close - this.barAt(i - 1)!.close;
      if (diff > 0) avgGain += diff;
      else avgLoss -= diff;
    }
    avgGain /= period;
    avgLoss /= period;
    for (let i = start + period; i < this.endExclusive; i++) {
      const diff = this.barAt(i)!.close - this.barAt(i - 1)!.close;
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    if (avgLoss <= 1e-12) return avgGain <= 1e-12 ? 50 : 100;
    const rs = avgGain / avgLoss;
    return 100 - 100 / (1 + rs);
  }

  /** 직전 거래일(`t - 1`)의 Internal Bar Strength `(Close - Low) / (High - Low)`를 반환한다. */
  prevIbs(): number | null {
    const prev = this.prevBar();
    if (!prev) return null;
    const range = prev.high - prev.low;
    return range > 0 ? (prev.close - prev.low) / range : 0.5;
  }

  /** 직전 `period`일 평균 노이즈 비율(`1 - |Open - Close| / (High - Low)`)을 반환한다. */
  adaptiveNoiseK(period: number): number | null {
    if (period <= 0 || !this.hasCompleteBars(period)) return null;
    let sum = 0;
    for (let i = this.endExclusive - period; i < this.endExclusive; i++) {
      const b = this.barAt(i)!;
      const w = b.high - b.low;
      const nr = w > 0 ? clampNumber(1 - Math.abs(b.open - b.close) / w, 0, 1) : 0.5;
      sum += nr;
    }
    return sum / period;
  }

  /** Kaufman Efficiency Ratio (`|Close[t-1] - Close[t-1-period]| / sum(|Close[k] - Close[k-1]|)`, `[0, 1]`). */
  efficiencyRatio(period: number): number | null {
    if (period <= 0 || !this.hasCompleteBars(period + 1)) return null;
    const latest = this.barAt(this.endExclusive - 1)!.close;
    const anchor = this.barAt(this.endExclusive - 1 - period)!.close;
    let path = 0;
    for (let i = this.endExclusive - period; i < this.endExclusive; i++) {
      path += Math.abs(this.barAt(i)!.close - this.barAt(i - 1)!.close);
    }
    if (path <= 1e-12) return 0;
    return clampNumber(Math.abs(latest - anchor) / path, 0, 1);
  }

  /**
   * 직전 `period`개 확정 거래일(`[t - period .. t - 1]`)의 일별 거래대금 중앙값(원)을 반환한다.
   * 결측이 있거나 봉 수가 부족하면 `null`을 반환한다 (`idx >= t` 접근은 `barAt`이 원천 차단).
   */
  medianTradingValue(period: number): number | null {
    if (period <= 0 || !this.hasCompleteBars(period)) return null;
    const vals: number[] = [];
    for (let i = this.endExclusive - period; i < this.endExclusive; i++) {
      const b = this.barAt(i)!;
      vals.push(b.tradingValue);
    }
    vals.sort((a, b) => a - b);
    const mid = Math.floor(vals.length / 2);
    return vals.length % 2 === 1
      ? vals[mid]
      : Math.round((vals[mid - 1] + vals[mid]) / 2);
  }

  /**
   * 초기 짧은 합성 단위 테스트 호환용: 가용한 과거 봉(`최대 maxPeriod개, strictly < t`)의 거래대금 중앙값을 반환한다.
   * 과거 봉이 0개인 첫 봉(`t === 0`)이면 `null`을 반환한다.
   */
  availableMedianTradingValue(maxPeriod: number): number | null {
    if (maxPeriod <= 0 || this.endExclusive <= 0) return null;
    const start = Math.max(0, this.endExclusive - maxPeriod);
    const vals: number[] = [];
    for (let i = start; i < this.endExclusive; i++) {
      const b = this.barAt(i);
      if (b !== null) vals.push(b.tradingValue);
    }
    if (vals.length === 0) return null;
    vals.sort((a, b) => a - b);
    const mid = Math.floor(vals.length / 2);
    return vals.length % 2 === 1
      ? vals[mid]
      : Math.round((vals[mid - 1] + vals[mid]) / 2);
  }
}

// ============================================================================
// Strategy Decision Contract (Strictly Ex-Ante before Day `t` Continuous Trading)
// ============================================================================

export interface HeldPositionView {
  readonly code: string;
  readonly qty: number;
  readonly entryDate: string;
  readonly entryDayIndex: number;
  readonly holdingTradingDays: number;
  readonly avgCostPerShareWon: number;
  readonly highestCloseSinceEntry: number;
}

/**
 * 장 시작 전(`09:00 KST` 시가 결정 직후 연속장 진입 전) 사전 배정되는 장중 돌파 주문 슬롯.
 * - `slotCashFraction`: 시가 리밸런싱 체결 직후 남은 가용 현금 중 이 슬롯에 고정 배정할 비율(`0 < f <= 1`, 전체 슬롯 합 `<= 1`).
 *   미체결 시 해당 현금은 당일 끝까지 현금으로 보존되며 절대 다른 슬롯으로 전용되지 않는다.
 */
export interface IntradayBreakoutSlotOrder {
  readonly code: string;
  readonly slotCashFraction: number;
  /** `Trigger[t] = applyEtfTickCeil(Open[t] + k * (High[t-1] - Low[t-1]))`. */
  readonly k: number;
  /** 당일 종가(`Close[t]`) 즉시 청산 여부 (기본 `false` = 오버나잇 다일 보유). */
  readonly exitAtSameDayClose?: boolean;
  readonly sleeveId?: string;
}

export interface MorningExecutionPlan {
  /**
   * `Open[t]` 동시호가 목표 포트폴리오 비중(`0 <= weight <= 1`, 합계 `<= 1.0`).
   * `null`이면 시가 리밸런싱을 수행하지 않고 현 보유 포지션을 유지한다(`explicitExitAtOpenCodes` 제외).
   */
  readonly openTargetWeights: Readonly<Record<string, number>> | null;
  /**
   * `openTargetWeights`가 주어졌을 때 미세 매매 억제용 비중 허용 오차 밴드(예: `0.03` = 3%p 미만 차이는 매매 생략).
   * 단, 목표 비중이 `0`인 완전 청산 종목이나 신규 편입 종목은 밴드와 무관하게 즉시 집행한다.
   */
  readonly rebalanceBandAbs?: number;
  /** `openTargetWeights`가 `null`일 때 개별적으로 `Open[t]`에 전량 청산할 종목 코드 목록. */
  readonly explicitExitAtOpenCodes?: readonly string[];
  /** `09:00 KST` 시가 체결 직후 잔여 현금에 사전 고정 슬롯으로 걸어둘 장중 변동성 돌파 매수 주문 목록. */
  readonly intradayBreakoutSlots?: readonly IntradayBreakoutSlotOrder[];
  /** `Open[t]` 매수 체결 종목들을 당일 종가(`Close[t]`)에 즉시 청산할지 여부 (장중 드리프트 실험용, 기본 `false`). */
  readonly exitOpenBuysAtSameDayClose?: boolean;
  /**
   * 당일 의사결정 시점에 사전 확정된 활성 폴드별 최소 `T-1` 60일 중앙값 거래대금 진입 게이트 오버라이드 (원).
   * (연속 Walk-Forward OOS에서 미래 폴드의 임계치를 앞당겨 참조하지 않도록 해당 폴드의 사전 동결 임계치만 적용한다.)
   */
  readonly minEntry60dMedianAdvWonOverride?: number;
}

export interface MorningDecisionContext {
  readonly dayIndex: number;
  readonly evalDate: string;
  readonly prevDate: string | null;
  readonly macro: PointInTimeMacroSnapshot;
  readonly holdings: ReadonlyMap<string, HeldPositionView>;
  /** 지정 종목의 `[0 .. dayIndex - 1]` 전용 방탄 히스토리 뷰를 반환한다. */
  readonly history: (code: string) => PointInTimeAssetHistory | null;
  readonly eligibleCodes: readonly string[];
}

export interface MultiAssetStrategyDefinition {
  readonly id: string;
  readonly label: string;
  readonly axis: PortfolioSimulationResult['axis'];
  readonly tierScope: StrategyTierScope;
  readonly allowsLeverageAndInverse: boolean;
  /** 평가 시작 시 전략 내부 상태(예: 리밸런싱 카운터)를 초기화하고 일별 의사결정 함수를 생성한다. */
  readonly createRunner: () => (ctx: MorningDecisionContext) => MorningExecutionPlan;
}

// ============================================================================
// Core Portfolio Backtest Runner
// ============================================================================

interface MutablePosition {
  code: string;
  taxCategory: EtfTaxCategory;
  qty: number;
  totalCostBasisWon: number; // 매수 체결금액 + 매수 수수료 합산 원가
  entryDate: string;
  entryDayIndex: number;
  highestCloseSinceEntry: number;
  roundTripInvestedWon: number;
  roundTripNetProceedsAfterTaxWon: number;
  exitAtSameDayClose: boolean;
}

export interface RunPortfolioSimulationParams {
  readonly calendarDates: readonly string[];
  readonly assetsByCode: ReadonlyMap<string, AlignedAssetSeries>;
  readonly eligibleCodes: readonly string[];
  readonly macro: MacroSeriesMap;
  readonly strategy: MultiAssetStrategyDefinition;
  readonly evalFrom: string;
  readonly evalTo: string;
  readonly costAndTax: BacktestCostAndTaxConfig;
  /** 기말 마지막 거래일 종가에서 잔여 보유 포지션을 마찰비용·세금 전액 차감하여 강제 순청산할지 여부 (기본 `true`). */
  readonly liquidateAtEnd?: boolean;
}

export function runPortfolioSimulation(
  params: RunPortfolioSimulationParams,
): PortfolioSimulationResult {
  const {
    calendarDates,
    assetsByCode,
    eligibleCodes,
    macro,
    strategy,
    evalFrom,
    evalTo,
    costAndTax,
  } = params;
  const liquidateAtEnd = params.liquidateAtEnd ?? true;
  const {
    initialCapitalWon,
    feeBps,
    slippageBps,
    adverseEtfTickRounding,
    taxMode,
  } = costAndTax;
  // ISA 비과세 한도는 시뮬레이션 전 기간(계좌 전체) 동안 단 1회만 차감한다 (연간 반복 차감 결함 수리 완료)
  let isaRemainingExemptionWon = Math.max(
    0,
    costAndTax.isaLifetimeExemptionWon ?? costAndTax.isaAnnualExemptionWon ?? 2_000_000,
  );
  let isaCarryLossWon = 0;

  const enforceAdvCap = costAndTax.enforceAdvCapacityCap ?? true;
  const maxOrderPct20dAdv = clampNumber(
    costAndTax.maxOrderPctOf20dMedianAdv ?? 1.0,
    0.01,
    100.0,
  );
  const minEntry60dAdvWon = Math.max(0, costAndTax.minEntry60dMedianAdvWon ?? 2_000_000_000);
  const signalLagDays = Math.max(0, Math.round(costAndTax.signalLagDays ?? 0));

  let evalStartIdx = -1;
  let evalEndIdx = -1;
  for (let i = 0; i < calendarDates.length; i++) {
    const d = calendarDates[i];
    if (d >= evalFrom && evalStartIdx === -1) evalStartIdx = i;
    if (d <= evalTo) evalEndIdx = i;
  }
  if (evalStartIdx === -1 || evalEndIdx === -1 || evalStartIdx > evalEndIdx) {
    throw new Error(`유효한 평가 구간 거래일이 없습니다: ${evalFrom}..${evalTo}`);
  }

  const decide = strategy.createRunner();
  const positions = new Map<string, MutablePosition>();
  const pendingFullExitCodes = new Set<string>();
  const trades: ExecutedTradeRecord[] = [];
  const roundTrips: CompletedRoundTripStat[] = [];
  const equityCurve: DailyEquityPoint[] = [];
  const lastSeenTradableBar = new Map<string, ResearchDailyBar>();

  let cashWon = initialCapitalWon;
  let peakEquityWon = initialCapitalWon;
  let maxDrawdownPct = 0;
  let totalFeeWon = 0;
  let totalSellTransactionTaxWon = 0;
  let totalSlippageWon = 0;
  let totalTaxWon = 0;
  let cashFloorViolations = 0;
  let advCapTrimmedOrBlockedOrderCount = 0;

  // ISA 연간 과세대상 실현 순손익 누적기 및 일반계좌 금융소득종합과세 대상 양(+)의 배당소득 누적기
  const isaAnnualTaxableNetPnl = new Map<string, number>();
  const annualPositiveDividendIncome = new Map<string, number>();
  const yearEndSettledTaxByYear = new Map<string, number>();
  const isaSettledYears = new Set<string>();
  const compTaxSettledYears = new Set<string>();

  // 동일 거래일·동일 종목((date, code)) 당일 누적 자발적 체결 금액 추적기 (이중 매도·중복 주문 1.0% ADV 우회 원천 차단)
  const dailyUsedAdvNotional = new Map<string, number>();

  const getRemainingDailyAdvWon = (
    tradeDate: string,
    code: string,
    adv20Won: number,
  ): number => {
    const maxDailyAdvWon = Math.floor(adv20Won * (maxOrderPct20dAdv / 100));
    const usedTodayWon = dailyUsedAdvNotional.get(`${tradeDate}:${code}`) ?? 0;
    return Math.max(0, maxDailyAdvWon - usedTodayWon);
  };

  const recordDailyUsedAdvWon = (
    tradeDate: string,
    code: string,
    grossNotionalWon: number,
  ): void => {
    if (grossNotionalWon <= 0) return;
    const key = `${tradeDate}:${code}`;
    dailyUsedAdvNotional.set(key, (dailyUsedAdvNotional.get(key) ?? 0) + grossNotionalWon);
  };

  const resolveExAnteAdvMetrics = (
    code: string,
    dayIndex: number,
  ): { adv20Won: number; adv60Won: number } => {
    const series = assetsByCode.get(code);
    if (!series) return { adv20Won: 0, adv60Won: 0 };
    if (dayIndex <= 0) {
      const fallback = Math.max(0, series.median2023TradingValueWon);
      return { adv20Won: fallback, adv60Won: fallback };
    }
    const hist = new PointInTimeAssetHistory(series, dayIndex);
    const adv20Won =
      hist.medianTradingValue(20) ?? hist.availableMedianTradingValue(20) ?? 0;
    const adv60Won =
      hist.medianTradingValue(60) ?? hist.availableMedianTradingValue(60) ?? 0;
    return { adv20Won, adv60Won };
  };

  const assertCashNonNegative = () => {
    if (cashWon < 0) {
      cashFloorViolations += 1;
      throw new Error(`현물계좌 현금 음수 불변식 위반: cashWon=${cashWon}`);
    }
  };

  const isGeneralWithholdingMode =
    taxMode === 'general_15_4' ||
    taxMode === 'general_comp_26_4' ||
    taxMode === 'general_comp_38_5';

  // 당일 의사결정 계획(MorningExecutionPlan)이 지정한 폴드별 사전 동결 진입 ADV 게이트 (미지정 시 기본 minEntry60dAdvWon)
  let currentDayMinEntry60dAdvWon = minEntry60dAdvWon;

  const executeSell = (
    code: string,
    sellQty: number,
    refPrice: number,
    bar: ResearchDailyBar,
    timing: ExecutedTradeRecord['executionTiming'],
    dayIndex: number,
    options?: {
      sleeveId?: string;
      settlementReason?: TerminalSettlementReason;
      tradeDateOverride?: string;
    },
  ): void => {
    const pos = positions.get(code);
    if (!pos || sellQty <= 0) return;
    if (timing === 'open' && !isTradableDailyBar(bar)) return;

    const asset = assetsByCode.get(code);
    const instrumentKind = asset?.spec.instrumentKind ?? 'etf';
    const sellTxTaxBps = Math.max(0, asset?.spec.sellTransactionTaxBps ?? 0);
    const execPrice = computeAdverseSellExecPrice(
      refPrice,
      slippageBps,
      adverseEtfTickRounding,
      instrumentKind,
    );

    const effectiveTradeDate = options?.tradeDateOverride ?? bar.date;
    const { adv20Won } = resolveExAnteAdvMetrics(code, dayIndex);
    let qty = Math.min(pos.qty, Math.floor(sellQty));
    if (enforceAdvCap && timing !== 'close_terminal') {
      const remainingAdvWon = getRemainingDailyAdvWon(effectiveTradeDate, code, adv20Won);
      const maxQtyByAdv = execPrice > 0 ? Math.floor(remainingAdvWon / execPrice) : 0;
      if (qty > maxQtyByAdv) {
        advCapTrimmedOrBlockedOrderCount += 1;
        qty = Math.max(0, maxQtyByAdv);
      }
    }
    if (qty <= 0) return;

    const yearKey = effectiveTradeDate.slice(0, 4);
    const grossNotionalWon = qty * execPrice;
    if (timing !== 'close_terminal') {
      recordDailyUsedAdvWon(effectiveTradeDate, code, grossNotionalWon);
    }
    const feeWon = Math.round((grossNotionalWon * feeBps) / 10_000);
    const sellTransactionTaxWon = Math.round((grossNotionalWon * sellTxTaxBps) / 10_000);
    const slippageWon = Math.max(0, Math.round((refPrice - execPrice) * qty));
    const netProceedsBeforeTaxWon = grossNotionalWon - feeWon - sellTransactionTaxWon;

    const proportionalCostWon =
      qty === pos.qty
        ? pos.totalCostBasisWon
        : Math.round((pos.totalCostBasisWon * qty) / pos.qty);
    const realizedPreTaxPnlWon = netProceedsBeforeTaxWon - proportionalCostWon;

    let taxWithheldWon = 0;
    if (pos.taxCategory === 'dividend_income_15_4') {
      if (realizedPreTaxPnlWon > 0) {
        annualPositiveDividendIncome.set(
          yearKey,
          (annualPositiveDividendIncome.get(yearKey) ?? 0) + realizedPreTaxPnlWon,
        );
      }
      if (isGeneralWithholdingMode && realizedPreTaxPnlWon > 0) {
        taxWithheldWon = Math.round(realizedPreTaxPnlWon * 0.154);
      } else if (taxMode === 'isa_9_9') {
        isaAnnualTaxableNetPnl.set(
          yearKey,
          (isaAnnualTaxableNetPnl.get(yearKey) ?? 0) + realizedPreTaxPnlWon,
        );
      }
    }

    const netCashInflowWon = netProceedsBeforeTaxWon - taxWithheldWon;
    cashWon += netCashInflowWon;
    if (cashWon < 0) cashFloorViolations += 1;

    totalFeeWon += feeWon;
    totalSellTransactionTaxWon += sellTransactionTaxWon;
    totalSlippageWon += slippageWon;
    totalTaxWon += taxWithheldWon;

    const tv = bar.tradingValue > 0 ? bar.tradingValue : Math.max(1, bar.close * Math.max(1, bar.volume));
    const participationPct = (grossNotionalWon / tv) * 100;
    const exAnte20dAdvParticipationPct =
      adv20Won > 0 ? (grossNotionalWon / adv20Won) * 100 : 0;

    trades.push({
      date: effectiveTradeDate,
      code,
      side: 'sell',
      executionTiming: timing,
      refPrice,
      execPrice,
      qty,
      grossNotionalWon,
      feeWon,
      sellTransactionTaxWon,
      slippageWon,
      taxWithheldWon,
      realizedPreTaxPnlWon,
      realizedAfterTaxPnlWon: realizedPreTaxPnlWon - taxWithheldWon,
      taxCategory: pos.taxCategory,
      dailyTradingValueWon: tv,
      participationPct,
      exAnte20dMedianAdvWon: adv20Won,
      exAnte20dAdvParticipationPct,
      ...(options?.sleeveId ? { sleeveId: options.sleeveId } : {}),
      ...(options?.settlementReason ? { settlementReason: options.settlementReason } : {}),
    });

    pos.qty -= qty;
    pos.totalCostBasisWon = Math.max(0, pos.totalCostBasisWon - proportionalCostWon);
    pos.roundTripNetProceedsAfterTaxWon += netCashInflowWon;

    if (pos.qty === 0) {
      pendingFullExitCodes.delete(code);
      const invested = pos.roundTripInvestedWon;
      const proceeds = pos.roundTripNetProceedsAfterTaxWon;
      const netPnlWon = proceeds - invested;
      roundTrips.push({
        code,
        entryDate: pos.entryDate,
        exitDate: effectiveTradeDate,
        holdingDays: Math.max(0, dayIndex - pos.entryDayIndex),
        investedWon: invested,
        netProceedsAfterTaxWon: proceeds,
        netPnlWon,
        returnPct: invested > 0 ? (netPnlWon / invested) * 100 : 0,
      });
      positions.delete(code);
    }
    assertCashNonNegative();
  };

  const executeBuyWithBudget = (
    code: string,
    budgetWon: number,
    maxAllowedCashWon: number,
    refPrice: number,
    bar: ResearchDailyBar,
    timing: ExecutedTradeRecord['executionTiming'],
    dayIndex: number,
    exitAtSameDayClose: boolean,
    sleeveId?: string,
  ): number => {
    const asset = assetsByCode.get(code);
    if (!asset || budgetWon <= 0 || maxAllowedCashWon <= 0) return 0;
    if (!isTradableDailyBar(bar)) return 0;

    const { adv20Won, adv60Won } = resolveExAnteAdvMetrics(code, dayIndex);
    let effectiveBudgetWon = budgetWon;
    if (enforceAdvCap) {
      if (currentDayMinEntry60dAdvWon > 0 && adv60Won < currentDayMinEntry60dAdvWon) {
        advCapTrimmedOrBlockedOrderCount += 1;
        return 0;
      }
      const remainingAdvWon = getRemainingDailyAdvWon(bar.date, code, adv20Won);
      if (remainingAdvWon <= 0) {
        advCapTrimmedOrBlockedOrderCount += 1;
        return 0;
      }
      if (effectiveBudgetWon > remainingAdvWon) {
        advCapTrimmedOrBlockedOrderCount += 1;
        effectiveBudgetWon = remainingAdvWon;
      }
    }

    const instrumentKind = asset.spec.instrumentKind ?? 'etf';
    const execPrice = computeAdverseBuyExecPrice(
      refPrice,
      slippageBps,
      adverseEtfTickRounding,
      instrumentKind,
    );
    const { qty, feeWon, totalOutflowWon } = computeSafeIntegerBuyQty(
      Math.min(cashWon, maxAllowedCashWon),
      effectiveBudgetWon,
      execPrice,
      feeBps,
    );
    if (qty <= 0) return 0;

    const grossNotionalWon = qty * execPrice;
    recordDailyUsedAdvWon(bar.date, code, grossNotionalWon);
    const slippageWon = Math.max(0, Math.round((execPrice - refPrice) * qty));
    cashWon -= totalOutflowWon;
    assertCashNonNegative();

    totalFeeWon += feeWon;
    totalSlippageWon += slippageWon;

    const tv = bar.tradingValue > 0 ? bar.tradingValue : Math.max(1, bar.close * Math.max(1, bar.volume));
    const participationPct = (grossNotionalWon / tv) * 100;
    const exAnte20dAdvParticipationPct =
      adv20Won > 0 ? (grossNotionalWon / adv20Won) * 100 : 0;

    trades.push({
      date: bar.date,
      code,
      side: 'buy',
      executionTiming: timing,
      refPrice,
      execPrice,
      qty,
      grossNotionalWon,
      feeWon,
      sellTransactionTaxWon: 0,
      slippageWon,
      taxWithheldWon: 0,
      realizedPreTaxPnlWon: 0,
      realizedAfterTaxPnlWon: 0,
      taxCategory: asset.spec.taxCategory,
      dailyTradingValueWon: tv,
      participationPct,
      exAnte20dMedianAdvWon: adv20Won,
      exAnte20dAdvParticipationPct,
      ...(sleeveId ? { sleeveId } : {}),
    });

    const existing = positions.get(code);
    if (existing) {
      existing.qty += qty;
      existing.totalCostBasisWon += totalOutflowWon;
      existing.roundTripInvestedWon += totalOutflowWon;
      if (exitAtSameDayClose) existing.exitAtSameDayClose = true;
    } else {
      positions.set(code, {
        code,
        taxCategory: asset.spec.taxCategory,
        qty,
        totalCostBasisWon: totalOutflowWon,
        entryDate: bar.date,
        entryDayIndex: dayIndex,
        highestCloseSinceEntry: bar.close,
        roundTripInvestedWon: totalOutflowWon,
        roundTripNetProceedsAfterTaxWon: 0,
        exitAtSameDayClose,
      });
    }

    return totalOutflowWon;
  };

  const coverCashDeficitForTax = (
    requiredTaxWon: number,
    dayIndex: number,
    reason: 'isa_tax_cover' | 'comp_tax_cover',
  ) => {
    if (cashWon >= requiredTaxWon || positions.size === 0) return;
    for (const [code, pos] of [...positions.entries()]) {
      if (cashWon >= requiredTaxWon) break;
      const bar = assetsByCode.get(code)?.alignedBars[dayIndex];
      if (!isTradableDailyBar(bar) || pos.qty <= 0) continue;
      const deficit = requiredTaxWon - cashWon;
      const approxNetPerShare = Math.max(1, bar.close * 0.992);
      const sellQty = Math.min(pos.qty, Math.ceil(deficit / approxNetPerShare));
      executeSell(code, sellQty, bar.close, bar, 'close_terminal', dayIndex, {
        settlementReason: reason,
      });
    }
  };

  const settleIsaYearTaxIfDue = (yearKey: string, dayIndex: number) => {
    if (taxMode !== 'isa_9_9' || isaSettledYears.has(yearKey)) return;
    isaSettledYears.add(yearKey);

    const computeIsaTaxState = (annualNet: number) => {
      const netAfterLoss = annualNet - isaCarryLossWon;
      if (netAfterLoss <= 0) {
        return {
          nextCarryLoss: -netAfterLoss,
          exemptionUsed: 0,
          taxDueWon: 0,
        };
      }
      const exemptionUsed = Math.min(isaRemainingExemptionWon, netAfterLoss);
      const taxableExcess = netAfterLoss - exemptionUsed;
      return {
        nextCarryLoss: 0,
        exemptionUsed,
        taxDueWon: Math.round(taxableExcess * 0.099),
      };
    };

    const initialState = computeIsaTaxState(isaAnnualTaxableNetPnl.get(yearKey) ?? 0);
    if (initialState.taxDueWon > 0 && cashWon < initialState.taxDueWon) {
      coverCashDeficitForTax(initialState.taxDueWon, dayIndex, 'isa_tax_cover');
    }

    const finalState = computeIsaTaxState(isaAnnualTaxableNetPnl.get(yearKey) ?? 0);
    isaCarryLossWon = finalState.nextCarryLoss;
    isaRemainingExemptionWon = Math.max(0, isaRemainingExemptionWon - finalState.exemptionUsed);

    if (finalState.taxDueWon <= 0) return;
    const actualDeducted = Math.min(cashWon, finalState.taxDueWon);
    cashWon -= actualDeducted;
    totalTaxWon += actualDeducted;
    yearEndSettledTaxByYear.set(
      yearKey,
      (yearEndSettledTaxByYear.get(yearKey) ?? 0) + actualDeducted,
    );
    assertCashNonNegative();
  };

  const settleComprehensiveIncomeTaxIfDue = (yearKey: string, dayIndex: number) => {
    if (
      (taxMode !== 'general_comp_26_4' && taxMode !== 'general_comp_38_5') ||
      compTaxSettledYears.has(yearKey)
    ) {
      return;
    }
    compTaxSettledYears.add(yearKey);
    const marginalRate = taxMode === 'general_comp_26_4' ? 0.264 : 0.385;
    const surtaxRate = marginalRate - 0.154; // 11.0%p 또는 23.1%p 추가 과세
    const thresholdWon = 20_000_000;

    const calcSurtax = () => {
      const divIncome = annualPositiveDividendIncome.get(yearKey) ?? 0;
      const excess = Math.max(0, divIncome - thresholdWon);
      return Math.round(excess * surtaxRate);
    };

    let surtaxDueWon = calcSurtax();
    if (surtaxDueWon <= 0) return;

    if (cashWon < surtaxDueWon) {
      coverCashDeficitForTax(surtaxDueWon, dayIndex, 'comp_tax_cover');
      surtaxDueWon = calcSurtax();
    }

    const actualDeducted = Math.min(cashWon, surtaxDueWon);
    cashWon -= actualDeducted;
    totalTaxWon += actualDeducted;
    yearEndSettledTaxByYear.set(
      yearKey,
      (yearEndSettledTaxByYear.get(yearKey) ?? 0) + actualDeducted,
    );
    assertCashNonNegative();
  };

  // 평가 시작 전 구간의 최근 거래 가능 봉을 초기화(상장폐지/흡수합병 정산 안전망)
  for (let preIdx = 0; preIdx < evalStartIdx; preIdx++) {
    for (const [code, series] of assetsByCode.entries()) {
      const b = series.alignedBars[preIdx];
      if (isTradableDailyBar(b)) {
        lastSeenTradableBar.set(code, b);
      }
    }
  }

  for (let t = evalStartIdx; t <= evalEndIdx; t++) {
    const evalDate = calendarDates[t];
    const prevDate = t >= 1 ? calendarDates[t - 1] : null;
    const decisionDayIdx = Math.max(0, t - signalLagDays);
    const macroDecisionDate = calendarDates[decisionDayIdx];
    const macroSnap = buildPointInTimeMacroSnapshot(macro, macroDecisionDate);

    // 0) 합병·상장폐지로 공식 거래가 영구 종료된(`lastBarDate < evalDate`) 보유 종목이 있으면 직전 최종 종가로 마찰·세금 차감 정산
    for (const [code, pos] of [...positions.entries()]) {
      const series = assetsByCode.get(code);
      if (series && series.lastBarDate < evalDate) {
        const lastBar = lastSeenTradableBar.get(code);
        if (lastBar) {
          executeSell(code, pos.qty, lastBar.close, lastBar, 'close_terminal', t, {
            settlementReason: 'delisting_merger_settlement',
            tradeDateOverride: evalDate,
          });
        }
      }
    }

    // 1) 장 시작 전 보유 포지션 읽기 전용 스냅샷 생성 (오직 t-1까지의 정보만 반영)
    const holdingsView = new Map<string, HeldPositionView>();
    for (const [code, pos] of positions.entries()) {
      holdingsView.set(code, {
        code,
        qty: pos.qty,
        entryDate: pos.entryDate,
        entryDayIndex: pos.entryDayIndex,
        holdingTradingDays: t - pos.entryDayIndex,
        avgCostPerShareWon: pos.qty > 0 ? pos.totalCostBasisWon / pos.qty : 0,
        highestCloseSinceEntry: pos.highestCloseSinceEntry,
      });
    }

    const historyCache = new Map<string, PointInTimeAssetHistory | null>();
    const getHistory = (code: string): PointInTimeAssetHistory | null => {
      if (historyCache.has(code)) return historyCache.get(code)!;
      const series = assetsByCode.get(code);
      const view = series ? new PointInTimeAssetHistory(series, decisionDayIdx) : null;
      historyCache.set(code, view);
      return view;
    };

    const plan = decide({
      dayIndex: decisionDayIdx,
      evalDate: macroDecisionDate,
      prevDate: decisionDayIdx >= 1 ? calendarDates[decisionDayIdx - 1] : null,
      macro: macroSnap,
      holdings: holdingsView,
      history: getHistory,
      eligibleCodes,
    });
    currentDayMinEntry60dAdvWon =
      plan.minEntry60dMedianAdvWonOverride !== undefined
        ? Math.max(0, plan.minEntry60dMedianAdvWonOverride)
        : minEntry60dAdvWon;

    // 2) 09:00 KST 시가 명시적 청산, 전일 ADV 캡 잔여 청산 연속 집행, 또는 목표 비중 리밸런싱 집행
    if (plan.explicitExitAtOpenCodes && plan.explicitExitAtOpenCodes.length > 0) {
      for (const exitCode of plan.explicitExitAtOpenCodes) {
        if (positions.has(exitCode)) {
          pendingFullExitCodes.add(exitCode);
        }
      }
    }

    if (plan.openTargetWeights !== null) {
      for (const [heldCode] of positions.entries()) {
        const rawW = plan.openTargetWeights[heldCode] ?? 0;
        if (!Number.isFinite(rawW) || rawW <= 1e-6) {
          pendingFullExitCodes.add(heldCode);
        } else {
          pendingFullExitCodes.delete(heldCode);
        }
      }
    }

    if (pendingFullExitCodes.size > 0) {
      for (const exitCode of [...pendingFullExitCodes]) {
        const pos = positions.get(exitCode);
        if (!pos) {
          pendingFullExitCodes.delete(exitCode);
          continue;
        }
        const bar = assetsByCode.get(exitCode)?.alignedBars[t];
        if (isTradableDailyBar(bar)) {
          executeSell(exitCode, pos.qty, bar.open, bar, 'open', t);
        }
      }
    }

    if (plan.openTargetWeights !== null) {
      // 총 목표 비중 합계 검증 및 1.0 상한 정규화 (현물계좌 레버리지 차입 원천 방지)
      const cleanWeights = new Map<string, number>();
      let weightSum = 0;
      for (const [code, rawW] of Object.entries(plan.openTargetWeights)) {
        if (!Number.isFinite(rawW) || rawW <= 1e-6) continue;
        if (!isTradableDailyBar(assetsByCode.get(code)?.alignedBars[t])) continue;
        cleanWeights.set(code, rawW);
        weightSum += rawW;
      }
      if (weightSum > 1.0) {
        for (const [code, w] of cleanWeights.entries()) {
          cleanWeights.set(code, w / weightSum);
        }
      }

      // Open[t] 기준 현재 총자산 평가
      let openPortfolioEquity = cashWon;
      for (const [code, pos] of positions.entries()) {
        const bar = assetsByCode.get(code)?.alignedBars[t];
        const fallbackClose =
          bar?.close ??
          lastSeenTradableBar.get(code)?.close ??
          pos.totalCostBasisWon / Math.max(1, pos.qty);
        const markOpen = isTradableDailyBar(bar) ? bar.open : fallbackClose;
        openPortfolioEquity += pos.qty * markOpen;
      }

      const band = Math.max(0, plan.rebalanceBandAbs ?? 0);

      // 2-A) 비중 축소(부분 매도)를 먼저 실행해 현금을 확보한다.
      // 불변식: cleanWeights에 등록되지 않은(원시 목표 비중 <= 1e-6) 전량 청산 대상 보유 종목은 모두 선행 루프(1220-1229행)에서
      // 이미 pendingFullExitCodes에 등록되어 당일 1.0% ADV 한도까지 매도되었으며, 미청산 잔량은 pendingFullExitCodes에 남아 익일 시가로 자동 이월된다.
      // (n6: weightSum > 1.0 정규화 후 비중이 1e-6 이하로 작아진 종목은 cleanWeights.has(code) === true이므로 오발동 없이 정상 비중 축소 경로를 탄다.)
      for (const [code, pos] of [...positions.entries()]) {
        const bar = assetsByCode.get(code)?.alignedBars[t];
        if (!isTradableDailyBar(bar)) continue;
        if (!cleanWeights.has(code)) {
          if (!pendingFullExitCodes.has(code)) {
            throw new Error(
              `불변식 위반: 전량 청산 대상(${code})이 선행 pendingFullExitCodes 등록에서 누락됨`,
            );
          }
          continue;
        }
        const targetW = cleanWeights.get(code)!;
        const currentVal = pos.qty * bar.open;
        const currentW = openPortfolioEquity > 0 ? currentVal / openPortfolioEquity : 0;
        if (currentW - targetW > band) {
          const targetVal = openPortfolioEquity * targetW;
          const excessVal = currentVal - targetVal;
          const trimQty = Math.floor(excessVal / bar.open);
          if (trimQty > 0) {
            executeSell(code, trimQty, bar.open, bar, 'open', t);
          }
        }
      }

      // 2-B) 매수(신규 진입 + 비중 확대): 매도 후 실제 평가자산 기준으로 안전 매수
      let postSellEquity = cashWon;
      for (const [code, pos] of positions.entries()) {
        const bar = assetsByCode.get(code)?.alignedBars[t];
        const fallbackClose =
          bar?.close ??
          lastSeenTradableBar.get(code)?.close ??
          pos.totalCostBasisWon / Math.max(1, pos.qty);
        const markOpen = isTradableDailyBar(bar) ? bar.open : fallbackClose;
        postSellEquity += pos.qty * markOpen;
      }

      const buyRequests: Array<{ code: string; deficitWon: number; bar: ResearchDailyBar }> = [];
      let totalDeficitWon = 0;

      for (const [code, targetW] of cleanWeights.entries()) {
        const bar = assetsByCode.get(code)?.alignedBars[t];
        if (!isTradableDailyBar(bar)) continue;
        const pos = positions.get(code);
        const currentVal = pos ? pos.qty * bar.open : 0;
        const currentW = postSellEquity > 0 ? currentVal / postSellEquity : 0;
        const isNewEntry = !pos || pos.qty === 0;
        if (isNewEntry || targetW - currentW > band) {
          const targetVal = postSellEquity * targetW;
          const deficitWon = Math.max(0, targetVal - currentVal);
          if (deficitWon > bar.open) {
            buyRequests.push({ code, deficitWon, bar });
            totalDeficitWon += deficitWon;
          }
        }
      }

      // 가용 현금을 초과하지 않도록 비례 스케일링하여 순서 편향 제거
      const scale =
        totalDeficitWon > cashWon && totalDeficitWon > 0 ? cashWon / totalDeficitWon : 1.0;
      const exitSameDay = plan.exitOpenBuysAtSameDayClose === true;
      for (const req of buyRequests) {
        const allocBudget = Math.floor(req.deficitWon * scale);
        executeBuyWithBudget(
          req.code,
          allocBudget,
          cashWon,
          req.bar.open,
          req.bar,
          'open',
          t,
          exitSameDay,
        );
      }
    }

    // 3) 장중 변동성 돌파 사전 고정 현금 슬롯 집행 (미체결 슬롯 현금 당일 전용 절대 금지!)
    if (plan.intradayBreakoutSlots && plan.intradayBreakoutSlots.length > 0 && cashWon > 0) {
      const validSlots = plan.intradayBreakoutSlots.filter(
        (s) => Number.isFinite(s.slotCashFraction) && s.slotCashFraction > 0,
      );
      let fracSum = 0;
      for (const s of validSlots) fracSum += s.slotCashFraction;
      const normScale = fracSum > 1.0 ? 1.0 / fracSum : 1.0;

      // 09:00 KST 시점의 가용 현금을 기준으로 각 슬롯 예산을 사전 동결!
      const frozenMorningCashWon = cashWon;
      for (const slot of validSlots) {
        const series = assetsByCode.get(slot.code);
        const todayBar = series?.alignedBars[t];
        const prevBar = t >= 1 ? series?.alignedBars[t - 1] : null;
        if (!isTradableDailyBar(todayBar) || !isTradableDailyBar(prevBar)) continue;
        const prevRange = prevBar.high - prevBar.low;
        if (prevRange <= 0) continue;

        const reservedSlotBudgetWon = Math.floor(
          frozenMorningCashWon * slot.slotCashFraction * normScale,
        );
        if (reservedSlotBudgetWon <= 0) continue;

        const instrumentKind = series?.spec.instrumentKind ?? 'etf';
        const rawTrigger = Math.max(todayBar.open, todayBar.open + slot.k * prevRange);
        const triggerPrice = adverseEtfTickRounding
          ? applyKrxTickCeil(rawTrigger, instrumentKind)
          : rawTrigger;

        // 당일 고가가 돌파 기준가 이상일 때만 해당 슬롯의 고정 예산 범위 안에서 체결
        if (todayBar.high >= triggerPrice) {
          executeBuyWithBudget(
            slot.code,
            reservedSlotBudgetWon,
            reservedSlotBudgetWon,
            triggerPrice,
            todayBar,
            'intraday_stop',
            t,
            slot.exitAtSameDayClose === true,
            slot.sleeveId,
          );
        }
      }
    }

    for (const [code, series] of assetsByCode.entries()) {
      const b = series.alignedBars[t];
      if (isTradableDailyBar(b)) {
        lastSeenTradableBar.set(code, b);
      }
    }

    // 4) 당일 종가 청산 예약 포지션(`exitAtSameDayClose`) 처리
    for (const [code, pos] of [...positions.entries()]) {
      if (!pos.exitAtSameDayClose) continue;
      const bar = assetsByCode.get(code)?.alignedBars[t];
      if (isTradableDailyBar(bar)) {
        executeSell(code, pos.qty, bar.close, bar, 'close_terminal', t, {
          settlementReason: 'same_day_close',
        });
      }
    }

    // 5) 기말 마지막 거래일 순청산 (미실현 이익의 마찰비용·세금 누락 원천 차단)
    const isLastEvalDay = t === evalEndIdx;
    if (isLastEvalDay && liquidateAtEnd && positions.size > 0) {
      for (const [code, pos] of [...positions.entries()]) {
        const bar =
          assetsByCode.get(code)?.alignedBars[t] ?? lastSeenTradableBar.get(code) ?? null;
        if (bar && bar.close > 0) {
          executeSell(code, pos.qty, bar.close, bar, 'close_terminal', t, {
            settlementReason: 'eval_end_liquidation',
            tradeDateOverride: evalDate,
          });
        }
      }
    }

    // 6) 연말(또는 평가 종료일) 도달 시 ISA(계좌 전체 단 1회 200만 원 비과세 + 9.9%) 또는 금융소득종합과세(26.4% / 38.5%) 정산
    const currentYear = evalDate.slice(0, 4);
    const nextEvalYear = t + 1 <= evalEndIdx ? calendarDates[t + 1].slice(0, 4) : null;
    if (nextEvalYear !== currentYear) {
      settleIsaYearTaxIfDue(currentYear, t);
      settleComprehensiveIncomeTaxIfDue(currentYear, t);
    }

    // 7) 장 마감 종가 기준 보유 포지션 고점 갱신 및 일별 총자산·낙폭 기록
    let marketValueWon = 0;
    for (const [code, pos] of positions.entries()) {
      const bar = assetsByCode.get(code)?.alignedBars[t];
      const markClose = bar?.close ?? lastSeenTradableBar.get(code)?.close ?? 0;
      if (markClose > 0) {
        pos.highestCloseSinceEntry = Math.max(pos.highestCloseSinceEntry, markClose);
        marketValueWon += pos.qty * markClose;
      } else {
        marketValueWon += pos.totalCostBasisWon;
      }
    }

    const equityWon = cashWon + marketValueWon;
    peakEquityWon = Math.max(peakEquityWon, equityWon);
    const drawdownPct = peakEquityWon > 0 ? ((peakEquityWon - equityWon) / peakEquityWon) * 100 : 0;
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdownPct);
    const grossExposurePct = equityWon > 0 ? (marketValueWon / equityWon) * 100 : 0;

    equityCurve.push({
      date: evalDate,
      cashWon,
      marketValueWon,
      equityWon,
      drawdownPct,
      grossExposurePct,
    });
  }

  const annualTaxableDividendIncomeObj: Record<string, number> = {};
  for (const [y, val] of annualPositiveDividendIncome.entries()) {
    annualTaxableDividendIncomeObj[y] = val;
  }

  return summarizeSimulationResult({
    strategy,
    evalFrom: calendarDates[evalStartIdx],
    evalTo: calendarDates[evalEndIdx],
    costAndTax,
    equityCurve,
    trades,
    roundTrips,
    maxDrawdownPct,
    totalFeeWon,
    totalSellTransactionTaxWon,
    totalSlippageWon,
    totalTaxWon,
    yearEndSettledTaxByYear,
    annualTaxableDividendIncomeWon: annualTaxableDividendIncomeObj,
    cashFloorViolations,
    advCapTrimmedOrBlockedOrderCount,
  });
}

// ============================================================================
// Performance, Annual/Monthly Matrix & Capacity Audit Aggregation
// ============================================================================

function computeRiskRatiosFromDailyReturns(
  dailyReturns: readonly number[],
  cagrPct: number,
  maxDrawdownPct: number,
): { sharpe: number; sortino: number; calmar: number } {
  const n = dailyReturns.length;
  if (n < 2) return { sharpe: 0, sortino: 0, calmar: 0 };
  let sum = 0;
  for (const r of dailyReturns) sum += r;
  const mean = sum / n;
  let sqAll = 0;
  let sqDown = 0;
  for (const r of dailyReturns) {
    const d = r - mean;
    sqAll += d * d;
    if (r < 0) sqDown += r * r;
  }
  const std = Math.sqrt(Math.max(0, sqAll / (n - 1)));
  const downStd = Math.sqrt(Math.max(0, sqDown / n));
  const sharpe = std > 1e-12 ? (mean / std) * Math.sqrt(252) : 0;
  const sortino = downStd > 1e-12 ? (mean / downStd) * Math.sqrt(252) : sharpe;
  const calmar = maxDrawdownPct > 1e-9 ? cagrPct / maxDrawdownPct : 0;
  return { sharpe, sortino, calmar };
}

function summarizeRoundTrips(rts: readonly CompletedRoundTripStat[]): {
  winRatePct: number;
  payoffRatio: number | null;
  profitFactor: number | null;
} {
  if (rts.length === 0) return { winRatePct: 0, payoffRatio: 0, profitFactor: 0 };
  const wins = rts.filter((r) => r.netPnlWon > 0);
  const losses = rts.filter((r) => r.netPnlWon < 0);
  const winRatePct = (wins.length / rts.length) * 100;
  const avgWinPct = wins.length > 0 ? wins.reduce((s, r) => s + r.returnPct, 0) / wins.length : 0;
  const avgLossPct =
    losses.length > 0 ? Math.abs(losses.reduce((s, r) => s + r.returnPct, 0) / losses.length) : 0;
  const payoffRatio =
    losses.length > 0 && avgLossPct > 1e-12 ? avgWinPct / avgLossPct : wins.length > 0 ? null : 0;
  const grossWin = wins.reduce((s, r) => s + r.netPnlWon, 0);
  const grossLoss = Math.abs(losses.reduce((s, r) => s + r.netPnlWon, 0));
  const profitFactor =
    grossLoss > 1e-9 ? grossWin / grossLoss : grossWin > 0 ? null : 0;
  return { winRatePct, payoffRatio, profitFactor };
}

function buildCapacityAudit(
  initialCapitalWon: number,
  trades: readonly ExecutedTradeRecord[],
  advCapTrimmedOrBlockedOrderCount: number,
): CapacityAuditSummary {
  if (trades.length === 0) {
    return {
      initialCapitalWon,
      totalExecutedFills: 0,
      maxParticipationPct: 0,
      p99ParticipationPct: 0,
      medianParticipationPct: 0,
      exceeds1PctFillCount: 0,
      maxExAnte20dAdvPct: 0,
      exceeds1PctExAnte20dAdvCount: 0,
      maxTerminalExAnte20dAdvPct: 0,
      advCapTrimmedOrBlockedOrderCount,
      worstFill: null,
    };
  }
  // 개별 체결 행이 아닌 (date, code) 일간 합산 체결 금액 기준으로 당일 거래대금 비중 및 사전 20일 ADV 1.0% 위반 건수를 집계한다.
  interface DailySymbolFillAgg {
    date: string;
    code: string;
    allGrossNotionalWon: number;
    voluntaryGrossNotionalWon: number;
    terminalGrossNotionalWon: number;
    dailyTradingValueWon: number;
    exAnte20dMedianAdvWon: number;
  }
  const byDateCode = new Map<string, DailySymbolFillAgg>();
  for (const t of trades) {
    const key = `${t.date}:${t.code}`;
    const existing = byDateCode.get(key);
    const isVoluntary = t.executionTiming !== 'close_terminal';
    const voluntaryAdd = isVoluntary ? t.grossNotionalWon : 0;
    const terminalAdd = isVoluntary ? 0 : t.grossNotionalWon;
    if (existing) {
      existing.allGrossNotionalWon += t.grossNotionalWon;
      existing.voluntaryGrossNotionalWon += voluntaryAdd;
      existing.terminalGrossNotionalWon += terminalAdd;
      existing.dailyTradingValueWon = Math.max(
        existing.dailyTradingValueWon,
        t.dailyTradingValueWon,
      );
      existing.exAnte20dMedianAdvWon = Math.max(
        existing.exAnte20dMedianAdvWon,
        t.exAnte20dMedianAdvWon,
      );
    } else {
      byDateCode.set(key, {
        date: t.date,
        code: t.code,
        allGrossNotionalWon: t.grossNotionalWon,
        voluntaryGrossNotionalWon: voluntaryAdd,
        terminalGrossNotionalWon: terminalAdd,
        dailyTradingValueWon: t.dailyTradingValueWon,
        exAnte20dMedianAdvWon: t.exAnte20dMedianAdvWon,
      });
    }
  }

  const dailyAggs = [...byDateCode.values()];
  const parts = dailyAggs
    .map((a) =>
      a.dailyTradingValueWon > 0 ? (a.allGrossNotionalWon / a.dailyTradingValueWon) * 100 : 0,
    )
    .sort((a, b) => a - b);
  const maxParticipationPct = parts[parts.length - 1];
  const p99Idx = Math.min(parts.length - 1, Math.floor(parts.length * 0.99));
  const midIdx = Math.floor(parts.length / 2);

  let worstAgg = dailyAggs[0];
  let worstPartPct =
    worstAgg.dailyTradingValueWon > 0
      ? (worstAgg.allGrossNotionalWon / worstAgg.dailyTradingValueWon) * 100
      : 0;
  let exceeds1PctFillCount = 0;
  let maxExAnte20dAdvPct = 0;
  let exceeds1PctExAnte20dAdvCount = 0;
  let maxTerminalExAnte20dAdvPct = 0;

  for (const agg of dailyAggs) {
    const partPct =
      agg.dailyTradingValueWon > 0
        ? (agg.allGrossNotionalWon / agg.dailyTradingValueWon) * 100
        : 0;
    if (partPct > 1.0 + 1e-9) exceeds1PctFillCount += 1;
    if (partPct > worstPartPct) {
      worstAgg = agg;
      worstPartPct = partPct;
    }
    if (agg.voluntaryGrossNotionalWon > 0) {
      const exAnteAdvPct =
        agg.exAnte20dMedianAdvWon > 0
          ? (agg.voluntaryGrossNotionalWon / agg.exAnte20dMedianAdvWon) * 100
          : 0;
      maxExAnte20dAdvPct = Math.max(maxExAnte20dAdvPct, exAnteAdvPct);
      if (exAnteAdvPct > 1.0 + 1e-9) {
        exceeds1PctExAnte20dAdvCount += 1;
      }
    }
    if (agg.terminalGrossNotionalWon > 0 && agg.exAnte20dMedianAdvWon > 0) {
      maxTerminalExAnte20dAdvPct = Math.max(
        maxTerminalExAnte20dAdvPct,
        (agg.terminalGrossNotionalWon / agg.exAnte20dMedianAdvWon) * 100,
      );
    }
  }

  // 자발적 시장 주문 기준 사전 20일 ADV 비중(위반 집계 기준과 동일)과 종단 정산분을 명시적으로 분리한다.
  const worstVoluntaryExAntePct =
    worstAgg.exAnte20dMedianAdvWon > 0
      ? (worstAgg.voluntaryGrossNotionalWon / worstAgg.exAnte20dMedianAdvWon) * 100
      : 0;
  const worstTerminalExAntePct =
    worstAgg.exAnte20dMedianAdvWon > 0
      ? (worstAgg.terminalGrossNotionalWon / worstAgg.exAnte20dMedianAdvWon) * 100
      : 0;

  return {
    initialCapitalWon,
    totalExecutedFills: trades.length,
    maxParticipationPct,
    p99ParticipationPct: parts[p99Idx],
    medianParticipationPct: parts[midIdx],
    exceeds1PctFillCount,
    maxExAnte20dAdvPct,
    exceeds1PctExAnte20dAdvCount,
    maxTerminalExAnte20dAdvPct,
    advCapTrimmedOrBlockedOrderCount,
    worstFill: {
      date: worstAgg.date,
      code: worstAgg.code,
      grossNotionalWon: worstAgg.allGrossNotionalWon,
      voluntaryGrossNotionalWon: worstAgg.voluntaryGrossNotionalWon,
      terminalGrossNotionalWon: worstAgg.terminalGrossNotionalWon,
      dailyTradingValueWon: worstAgg.dailyTradingValueWon,
      participationPct: worstPartPct,
      exAnte20dMedianAdvWon: worstAgg.exAnte20dMedianAdvWon,
      exAnte20dAdvParticipationPct: worstVoluntaryExAntePct,
      terminalExAnte20dAdvParticipationPct: worstTerminalExAntePct,
    },
  };
}

function summarizeSimulationResult(params: {
  strategy: MultiAssetStrategyDefinition;
  evalFrom: string;
  evalTo: string;
  costAndTax: BacktestCostAndTaxConfig;
  equityCurve: readonly DailyEquityPoint[];
  trades: readonly ExecutedTradeRecord[];
  roundTrips: readonly CompletedRoundTripStat[];
  maxDrawdownPct: number;
  totalFeeWon: number;
  totalSellTransactionTaxWon: number;
  totalSlippageWon: number;
  totalTaxWon: number;
  yearEndSettledTaxByYear: ReadonlyMap<string, number>;
  annualTaxableDividendIncomeWon: Readonly<Record<string, number>>;
  cashFloorViolations: number;
  advCapTrimmedOrBlockedOrderCount: number;
}): PortfolioSimulationResult {
  const {
    strategy,
    evalFrom,
    evalTo,
    costAndTax,
    equityCurve,
    trades,
    roundTrips,
    maxDrawdownPct,
    totalFeeWon,
    totalSellTransactionTaxWon,
    totalSlippageWon,
    totalTaxWon,
    yearEndSettledTaxByYear,
    annualTaxableDividendIncomeWon,
    cashFloorViolations,
    advCapTrimmedOrBlockedOrderCount,
  } = params;

  const startEquityWon = costAndTax.initialCapitalWon;
  const finalEquityWon = equityCurve.at(-1)?.equityWon ?? startEquityWon;
  const totalReturnPct = (finalEquityWon / startEquityWon - 1) * 100;

  const spanCalendarDays = Math.max(1, ymdToEpochDays(evalTo) - ymdToEpochDays(evalFrom) + 1);
  const years = spanCalendarDays / 365.25;
  const cagrPct =
    finalEquityWon > 0 && years > 0
      ? (Math.pow(finalEquityWon / startEquityWon, 1 / years) - 1) * 100
      : -100;

  const allDailyRets: number[] = [];
  let prevEq = startEquityWon;
  for (const pt of equityCurve) {
    allDailyRets.push(prevEq > 0 ? pt.equityWon / prevEq - 1 : 0);
    prevEq = pt.equityWon;
  }

  const { sharpe, sortino, calmar } = computeRiskRatiosFromDailyReturns(
    allDailyRets,
    cagrPct,
    maxDrawdownPct,
  );
  const rtStats = summarizeRoundTrips(roundTrips);

  // 연도별 분해 (연속 자산곡선의 연말 대비 연말 슬라이스)
  const yearsSet: string[] = [];
  for (const pt of equityCurve) {
    const y = pt.date.slice(0, 4);
    if (yearsSet.at(-1) !== y) yearsSet.push(y);
  }

  const annualMetrics: Record<string, AnnualPeriodMetrics> = {};
  let yearStartEq = startEquityWon;
  for (const yStr of yearsSet) {
    const yPts = equityCurve.filter((p) => p.date.slice(0, 4) === yStr);
    if (yPts.length === 0) continue;
    const yEndEq = yPts[yPts.length - 1].equityWon;
    const yRetPct = yearStartEq > 0 ? (yEndEq / yearStartEq - 1) * 100 : 0;

    let yPeak = yearStartEq;
    let yMdd = 0;
    const yDailyRets: number[] = [];
    let pEq = yearStartEq;
    for (const pt of yPts) {
      yPeak = Math.max(yPeak, pt.equityWon);
      const dd = yPeak > 0 ? ((yPeak - pt.equityWon) / yPeak) * 100 : 0;
      yMdd = Math.max(yMdd, dd);
      yDailyRets.push(pEq > 0 ? pt.equityWon / pEq - 1 : 0);
      pEq = pt.equityWon;
    }

    const yRatios = computeRiskRatiosFromDailyReturns(yDailyRets, yRetPct, yMdd);
    const yTrades = trades.filter((tr) => tr.date.slice(0, 4) === yStr);
    const yRts = roundTrips.filter((rt) => rt.exitDate.slice(0, 4) === yStr);
    const yRtStats = summarizeRoundTrips(yRts);

    annualMetrics[yStr] = {
      year: Number(yStr),
      fromDate: yPts[0].date,
      toDate: yPts[yPts.length - 1].date,
      tradingDays: yPts.length,
      startEquityWon: yearStartEq,
      endEquityWon: yEndEq,
      returnPct: yRetPct,
      maxDrawdownPct: yMdd,
      sharpe: yRatios.sharpe,
      sortino: yRatios.sortino,
      calmar: yRatios.calmar,
      buyFillCount: yTrades.filter((tr) => tr.side === 'buy').length,
      sellFillCount: yTrades.filter((tr) => tr.side === 'sell').length,
      roundTripCount: yRts.length,
      winRatePct: yRtStats.winRatePct,
      payoffRatio: yRtStats.payoffRatio,
      profitFactor: yRtStats.profitFactor,
      totalFeeWon: yTrades.reduce((s, tr) => s + tr.feeWon, 0),
      totalSlippageWon: yTrades.reduce((s, tr) => s + tr.slippageWon, 0),
      totalTaxWon:
        yTrades.reduce((s, tr) => s + tr.taxWithheldWon, 0) +
        (yearEndSettledTaxByYear.get(yStr) ?? 0),
    };
    yearStartEq = yEndEq;
  }

  // 월별 수익률 매트릭스
  const ymList: string[] = [];
  for (const pt of equityCurve) {
    const ym = `${pt.date.slice(0, 4)}-${pt.date.slice(4, 6)}`;
    if (ymList.at(-1) !== ym) ymList.push(ym);
  }
  const monthlyReturns: MonthlyReturnCell[] = [];
  let mStartEq = startEquityWon;
  for (const ym of ymList) {
    const compactYm = ym.replace('-', '');
    const mPts = equityCurve.filter((p) => p.date.slice(0, 6) === compactYm);
    const mEndEq = mPts.at(-1)?.equityWon ?? mStartEq;
    let mPeak = mStartEq;
    let mMdd = 0;
    for (const pt of mPts) {
      mPeak = Math.max(mPeak, pt.equityWon);
      if (mPeak > 0) mMdd = Math.max(mMdd, ((mPeak - pt.equityWon) / mPeak) * 100);
    }
    const mTrades = trades.filter((tr) => tr.date.slice(0, 6) === compactYm).length;
    monthlyReturns.push({
      yearMonth: ym,
      returnPct: mStartEq > 0 ? (mEndEq / mStartEq - 1) * 100 : 0,
      endEquityWon: mEndEq,
      maxDrawdownPct: mMdd,
      tradeFillsCount: mTrades,
    });
    mStartEq = mEndEq;
  }

  return {
    strategyId: strategy.id,
    label: strategy.label,
    axis: strategy.axis,
    tierScope: strategy.tierScope,
    allowsLeverageAndInverse: strategy.allowsLeverageAndInverse,
    evalFrom,
    evalTo,
    config: costAndTax,
    startEquityWon,
    finalEquityWon,
    totalReturnPct,
    cagrPct,
    maxDrawdownPct,
    sharpe,
    sortino,
    calmar,
    annualMetrics,
    monthlyReturns,
    roundTripCount: roundTrips.length,
    annualTurnoverTradesPerYear: years > 0 ? roundTrips.length / years : 0,
    winRatePct: rtStats.winRatePct,
    payoffRatio: rtStats.payoffRatio,
    profitFactor: rtStats.profitFactor,
    totalFeeWon,
    totalSellTransactionTaxWon,
    totalSlippageWon,
    totalTaxWon,
    annualTaxableDividendIncomeWon,
    cashFloorViolations,
    capacityAudit: buildCapacityAudit(
      startEquityWon,
      trades,
      advCapTrimmedOrBlockedOrderCount,
    ),
    equityCurve,
    trades,
  };
}
