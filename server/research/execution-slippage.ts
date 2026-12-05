/**
 * 실행 체결 슬리피지(터치 호가 기준) 및 무편향 B군 반스프레드 비교(중간가 기준) 순수 계산 모듈.
 * - RSI 동결 채점기(`shared/quant/friction.ts`) 표면을 일절 변경하지 않도록 `server/research/` 하위 비동결 경로에 격리한다.
 * - `realizedSlippageBps`: 터치 호가(`orderbook_ask1` / `orderbook_bid1`) 기준 순수 실행 슬리피지(bps, 양수=불리/비용).
 *   `quote_last` 주문은 터치 호가 슬리피지 표본과 절대 혼합하지 않는다.
 * - `bGroupFrictionComparisonBps`: 양방향 호가 중간가(`decisionMidPrice = (ask1 + bid1) / 2 > 0`)가 기록된 체결에 한해,
 *   중간가 대비 체결 슬리피지(`midSlippageBps`)에서 B군 기대 편도 반스프레드(`stock: 5bps`, `etf: 2bps`)를 차감한 무편향 편차(bps)를 산출한다
 *   (시장 충격항 및 `cost_source = 'estimated'` 수수료·매도세 추정치 미포함).
 */
import { resolveFrictionConfig, type FrictionConfig } from '../../shared/quant/index.ts';

/** 체결 원장 자산군 분류. */
export type ExecutionAssetKind = 'stock' | 'etf' | 'unknown';

/** 터치 호가 슬리피지 측정이 허용되는 기준 호가 출처. */
export type TouchDecisionQuoteSource = 'orderbook_ask1' | 'orderbook_bid1';

/** 단건 실현 슬리피지 집계 입력 표본. */
export interface RealizedSlippageSample {
  side: 'buy' | 'sell';
  assetKind: ExecutionAssetKind;
  filledQty: number;
  filledAmtWon: number;
  decisionQuotePrice: number;
  decisionQuoteSource?: string | null;
  decisionMidPrice?: number | null;
}

/** 다건 실현 슬리피지·중간가 기반 B군 반스프레드 비교 집계 결과. */
export interface AggregatedRealizedSlippage {
  /** 유효 터치 호가 슬리피지 표본 건수. */
  sampleCount: number;
  /** 유효 중간가(`decisionMidPrice > 0`) B군 비교 표본 건수. */
  midSampleCount: number;
  /** 터치 호가 기준 총 명목 거래대금(`decisionQuotePrice * filledQty`). */
  totalDecisionNotional: number;
  /** 중간가 기준 총 명목 거래대금(`decisionMidPrice * filledQty`). */
  totalMidDecisionNotional: number;
  /** 터치 호가(`ask1`/`bid1`) 대비 가중 평균 실현 슬리피지(bps, 양수=불리/비용). */
  realizedSlippageBps: number | null;
  /** 중간가(`mid`) 대비 가중 평균 체결 슬리피지(bps, 양수=불리/비용). */
  midRealizedSlippageBps: number | null;
  /** 중간가 표본의 가중 평균 B군 기대 편도 반스프레드(bps). */
  expectedBGroupHalfSpreadBps: number | null;
  /** 중간가 기준 무편향 B군 반스프레드 편차(`midRealizedSlippageBps - expectedBGroupHalfSpreadBps`, 충격항·추정 수수료/세금 제외). */
  bGroupFrictionComparisonBps: number | null;
}

/**
 * 주문 방향(`buy`/`sell`)에 대해 순수 터치 호가 출처(`orderbook_ask1` / `orderbook_bid1`)인지 판별한다.
 * - `quote_last` 등 비-터치 출처는 터치 슬리피지 왜곡을 막기 위해 배제한다.
 */
export function isTouchQuoteSourceForSide(
  side: 'buy' | 'sell',
  source: unknown,
): source is TouchDecisionQuoteSource {
  if (side === 'buy') return source === 'orderbook_ask1';
  if (side === 'sell') return source === 'orderbook_bid1';
  return false;
}

/**
 * 판단 시점 터치 호가(`decisionQuotePrice`: 매수 `ask1` · 매도 `bid1`) 대비 실현 슬리피지(bps)를 계산한다.
 * - 양수(`> 0`): 불리 체결(비용 발생)
 * - 음수(`< 0`): 유리 체결(가격 개선)
 */
export function computeRealizedSlippageBps(input: {
  side: 'buy' | 'sell';
  decisionQuotePrice: number;
  avgFillPrice: number;
}): number | null {
  if (input.side !== 'buy' && input.side !== 'sell') return null;
  if (
    !Number.isFinite(input.decisionQuotePrice) ||
    input.decisionQuotePrice <= 0 ||
    !Number.isFinite(input.avgFillPrice) ||
    input.avgFillPrice <= 0
  ) {
    return null;
  }
  const rawBps =
    input.side === 'buy'
      ? ((input.avgFillPrice - input.decisionQuotePrice) / input.decisionQuotePrice) * 10_000
      : ((input.decisionQuotePrice - input.avgFillPrice) / input.decisionQuotePrice) * 10_000;
  return Number.isFinite(rawBps) ? rawBps : null;
}

/**
 * 판단 시점 중간가(`decisionMidPrice = (ask1 + bid1) / 2`) 대비 실현 슬리피지(bps)를 계산한다.
 * - 매수(`buy`): `((avgFillPrice - decisionMidPrice) / decisionMidPrice) * 10000`
 * - 매도(`sell`): `((decisionMidPrice - avgFillPrice) / decisionMidPrice) * 10000`
 */
export function computeMidSlippageBps(input: {
  side: 'buy' | 'sell';
  decisionMidPrice: number;
  avgFillPrice: number;
}): number | null {
  if (input.side !== 'buy' && input.side !== 'sell') return null;
  if (
    !Number.isFinite(input.decisionMidPrice) ||
    input.decisionMidPrice <= 0 ||
    !Number.isFinite(input.avgFillPrice) ||
    input.avgFillPrice <= 0
  ) {
    return null;
  }
  const rawBps =
    input.side === 'buy'
      ? ((input.avgFillPrice - input.decisionMidPrice) / input.decisionMidPrice) * 10_000
      : ((input.decisionMidPrice - input.avgFillPrice) / input.decisionMidPrice) * 10_000;
  return Number.isFinite(rawBps) ? rawBps : null;
}

/**
 * 자산군별 B군 시장 물리 기대 편도 반스프레드(bps)를 반환한다.
 * - 주식(`'stock'`) 및 미식별(`'unknown'`): 기본 `halfSpreadBps = 5` bps
 * - ETF/ETN(`'etf'`): 기본 `etfHalfSpreadBps = 2` bps
 */
export function expectedBGroupHalfSpreadBps(
  assetKind: ExecutionAssetKind,
  config?: Partial<FrictionConfig>,
): number {
  const cfg = resolveFrictionConfig(config);
  const mult = Math.max(0, Number.isFinite(cfg.costMultiplier) ? cfg.costMultiplier : 1);
  const baseBps = assetKind === 'etf' ? cfg.etfHalfSpreadBps : cfg.halfSpreadBps;
  return baseBps * mult;
}

/**
 * 중간가(`decisionMidPrice > 0`) 기준 실현 슬리피지에서 B군 기대 편도 반스프레드를 차감한 무편향 편차(bps)를 계산한다.
 * - `decisionMidPrice`가 없거나 0 이하이면 억지 추정하지 않고 `null`을 반환한다.
 * - 예: `ask1=10050, bid1=9950, mid=10000, fill=10050` 주식 매수 시
 *   `midSlippageBps = +50bps`, 주식 B군 반스프레드 `5bps` → `+45bps` 반환(체계적 `-halfSpread` 편향 제거).
 */
export function computeBGroupFrictionComparisonBps(params: {
  side: 'buy' | 'sell';
  assetKind: ExecutionAssetKind;
  decisionMidPrice: number | null | undefined;
  avgFillPrice: number;
  config?: Partial<FrictionConfig>;
}): number | null {
  if (
    typeof params.decisionMidPrice !== 'number' ||
    !Number.isFinite(params.decisionMidPrice) ||
    params.decisionMidPrice <= 0
  ) {
    return null;
  }
  const midSlipBps = computeMidSlippageBps({
    side: params.side,
    decisionMidPrice: params.decisionMidPrice,
    avgFillPrice: params.avgFillPrice,
  });
  if (midSlipBps === null) return null;
  const expectedBps = expectedBGroupHalfSpreadBps(params.assetKind, params.config);
  if (!Number.isFinite(expectedBps)) return null;
  const diff = midSlipBps - expectedBps;
  return Number.isFinite(diff) ? diff : null;
}

/**
 * 복수 체결 표본에 대해 터치 호가 기준 실현 슬리피지(`realizedSlippageBps`)와
 * 중간가(`decisionMidPrice > 0`) 기준 무편향 B군 반스프레드 편차(`bGroupFrictionComparisonBps`)를 집계한다.
 * - `decisionQuoteSource`가 지정된 경우 반드시 해당 방향의 터치 호가(`orderbook_ask1` / `orderbook_bid1`)여야 하며,
 *   `quote_last` 표본은 제외한다.
 * - `decisionMidPrice > 0` 표본이 0건이면 `bGroupFrictionComparisonBps`는 `null`을 유지한다.
 */
export function aggregateRealizedSlippageSamples(
  samples: readonly RealizedSlippageSample[],
  config?: Partial<FrictionConfig>,
): AggregatedRealizedSlippage {
  let validTouchCount = 0;
  let totalTouchWeight = 0;
  let weightedTouchSlippageSum = 0;

  let validMidCount = 0;
  let totalMidWeight = 0;
  let weightedMidSlippageSum = 0;
  let weightedExpectedSum = 0;

  for (const s of samples) {
    if (
      (s.side !== 'buy' && s.side !== 'sell') ||
      typeof s.decisionQuotePrice !== 'number' ||
      !Number.isFinite(s.decisionQuotePrice) ||
      s.decisionQuotePrice <= 0 ||
      !Number.isSafeInteger(s.filledQty) ||
      s.filledQty <= 0 ||
      !Number.isFinite(s.filledAmtWon) ||
      s.filledAmtWon <= 0
    ) {
      continue;
    }

    if (
      s.decisionQuoteSource !== undefined &&
      s.decisionQuoteSource !== null &&
      !isTouchQuoteSourceForSide(s.side, s.decisionQuoteSource)
    ) {
      continue;
    }

    const avgFillPrice = s.filledAmtWon / s.filledQty;
    const touchSlipBps = computeRealizedSlippageBps({
      side: s.side,
      decisionQuotePrice: s.decisionQuotePrice,
      avgFillPrice,
    });
    const touchNotional = s.decisionQuotePrice * s.filledQty;
    if (touchSlipBps === null || !Number.isFinite(touchNotional) || touchNotional <= 0) {
      continue;
    }

    validTouchCount += 1;
    totalTouchWeight += touchNotional;
    weightedTouchSlippageSum += touchSlipBps * touchNotional;

    if (
      typeof s.decisionMidPrice === 'number' &&
      Number.isFinite(s.decisionMidPrice) &&
      s.decisionMidPrice > 0
    ) {
      const midSlipBps = computeMidSlippageBps({
        side: s.side,
        decisionMidPrice: s.decisionMidPrice,
        avgFillPrice,
      });
      const midNotional = s.decisionMidPrice * s.filledQty;
      const expectedBps = expectedBGroupHalfSpreadBps(s.assetKind, config);
      if (
        midSlipBps !== null &&
        Number.isFinite(midNotional) &&
        midNotional > 0 &&
        Number.isFinite(expectedBps)
      ) {
        validMidCount += 1;
        totalMidWeight += midNotional;
        weightedMidSlippageSum += midSlipBps * midNotional;
        weightedExpectedSum += expectedBps * midNotional;
      }
    }
  }

  if (validTouchCount === 0 || totalTouchWeight <= 0) {
    return {
      sampleCount: 0,
      midSampleCount: 0,
      totalDecisionNotional: 0,
      totalMidDecisionNotional: 0,
      realizedSlippageBps: null,
      midRealizedSlippageBps: null,
      expectedBGroupHalfSpreadBps: null,
      bGroupFrictionComparisonBps: null,
    };
  }

  const realizedSlippageBps = weightedTouchSlippageSum / totalTouchWeight;
  if (validMidCount === 0 || totalMidWeight <= 0) {
    return {
      sampleCount: validTouchCount,
      midSampleCount: 0,
      totalDecisionNotional: totalTouchWeight,
      totalMidDecisionNotional: 0,
      realizedSlippageBps,
      midRealizedSlippageBps: null,
      expectedBGroupHalfSpreadBps: null,
      bGroupFrictionComparisonBps: null,
    };
  }

  const midRealizedSlippageBps = weightedMidSlippageSum / totalMidWeight;
  const expectedHalfSpread = weightedExpectedSum / totalMidWeight;
  const bGroupFrictionComparisonBps = midRealizedSlippageBps - expectedHalfSpread;

  return {
    sampleCount: validTouchCount,
    midSampleCount: validMidCount,
    totalDecisionNotional: totalTouchWeight,
    totalMidDecisionNotional: totalMidWeight,
    realizedSlippageBps,
    midRealizedSlippageBps,
    expectedBGroupHalfSpreadBps: expectedHalfSpread,
    bGroupFrictionComparisonBps,
  };
}
