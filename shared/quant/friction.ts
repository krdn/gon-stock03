/**
 * B군 시장 물리(KRX 호가단위 · 증권거래세 · 수수료 · 스프레드+제곱근 충격 슬리피지 · ±30% 상하한가) 모듈.
 * 연구·시뮬레이션의 기본 경로에서는 본 시장 물리를 우회하거나 임의로 완화할 수 없다.
 */
import { createHash } from 'node:crypto';
import type { CostBreakdown, FrictionConfig, OrderSide } from './types.ts';

/** 기본 매매 수수료율(1.5 bps, shared/contracts.ts DEMO_FEE_BPS와 동일). */
export const DEFAULT_COMMISSION_BPS = 1.5;

/** 2026년 기준 국내주식 매도 증권거래세율(0.20%, ETF 면제, 원 미만 절사). */
export const KR_STOCK_SELL_TAX_RATE = 0.002;

/** B군 시장 물리 기본 버전 식별자. */
export const BASE_FRICTION_VERSION = 'krx-b-physics-v1';

/** 기본 B군 시장 마찰 설정. */
export const DEFAULT_FRICTION_CONFIG: Readonly<FrictionConfig> = {
  commissionBps: DEFAULT_COMMISSION_BPS,
  halfSpreadBps: 5,
  etfHalfSpreadBps: 2,
  impactCoeff: 0.1,
  advLookback: 20,
  volLookback: 20,
  applyTickRounding: true,
  applySellTax: true,
  applyPriceLimits: true,
  costMultiplier: 1,
};

/**
 * 부분 마찰 설정을 기본 B군 시장 물리 설정과 병합한다.
 */
export function resolveFrictionConfig(partial?: Partial<FrictionConfig>): FrictionConfig {
  return {
    commissionBps: partial?.commissionBps ?? DEFAULT_FRICTION_CONFIG.commissionBps,
    halfSpreadBps: partial?.halfSpreadBps ?? DEFAULT_FRICTION_CONFIG.halfSpreadBps,
    etfHalfSpreadBps: partial?.etfHalfSpreadBps ?? DEFAULT_FRICTION_CONFIG.etfHalfSpreadBps,
    impactCoeff: partial?.impactCoeff ?? DEFAULT_FRICTION_CONFIG.impactCoeff,
    advLookback: partial?.advLookback ?? DEFAULT_FRICTION_CONFIG.advLookback,
    volLookback: partial?.volLookback ?? DEFAULT_FRICTION_CONFIG.volLookback,
    applyTickRounding: partial?.applyTickRounding ?? DEFAULT_FRICTION_CONFIG.applyTickRounding,
    applySellTax: partial?.applySellTax ?? DEFAULT_FRICTION_CONFIG.applySellTax,
    applyPriceLimits: partial?.applyPriceLimits ?? DEFAULT_FRICTION_CONFIG.applyPriceLimits,
    costMultiplier: partial?.costMultiplier ?? DEFAULT_FRICTION_CONFIG.costMultiplier,
  };
}

/**
 * 현재 적용된 마찰 설정의 결정론 버전 해시 태그를 생성한다.
 */
export function computeFrictionVersion(config: FrictionConfig): string {
  const payload = JSON.stringify({
    v: BASE_FRICTION_VERSION,
    commissionBps: config.commissionBps,
    halfSpreadBps: config.halfSpreadBps,
    etfHalfSpreadBps: config.etfHalfSpreadBps,
    impactCoeff: config.impactCoeff,
    advLookback: config.advLookback,
    volLookback: config.volLookback,
    applyTickRounding: config.applyTickRounding,
    applySellTax: config.applySellTax,
    applyPriceLimits: config.applyPriceLimits,
    costMultiplier: config.costMultiplier,
  });
  const digest = createHash('sha256').update(payload).digest('hex').slice(0, 12);
  return `${BASE_FRICTION_VERSION}:${digest}`;
}

/**
 * 2023년 KRX 개정 호가단위표에 따른 호가단위(원)를 반환한다.
 * - 주식: <2,000(1), <5,000(5), <20,000(10), <50,000(50), <200,000(100), <500,000(500), >=500,000(1,000)
 * - ETF: <2,000(1), >=2,000(5)
 */
export function krxTickSize(price: number, isEtf: boolean): number {
  if (!Number.isFinite(price) || price < 2_000) return 1;
  if (isEtf) return 5;
  if (price < 5_000) return 5;
  if (price < 20_000) return 10;
  if (price < 50_000) return 50;
  if (price < 200_000) return 100;
  if (price < 500_000) return 500;
  return 1_000;
}

/**
 * 가격을 2023 KRX 개정 호가단위로 반올림·올림·내림한다.
 * 모든 구간 경계값(2천·5천·2만·5만·20만·50만원)은 인접 양측 호가단위의 공배수이므로
 * 경계 전이 시에도 유효한 KRX 호가가 보장된다.
 */
export function roundToKrxTick(
  price: number,
  isEtf: boolean,
  direction: 'up' | 'down' | 'nearest' = 'nearest',
): number {
  if (!Number.isFinite(price) || price <= 1) return 1;
  const tick = krxTickSize(price, isEtf);
  if (direction === 'up') {
    return Math.max(1, Math.ceil(price / tick - 1e-12) * tick);
  }
  if (direction === 'down') {
    return Math.max(1, Math.floor(price / tick + 1e-12) * tick);
  }
  return Math.max(1, Math.round(price / tick) * tick);
}

/**
 * 체결 대금 기준 매매 수수료를 원 미만 올림으로 계산한다.
 * shared/contracts.ts의 calcDemoFee와 동일한 계산식을 따른다.
 */
export function calcCommission(notional: number, commissionBps = DEFAULT_COMMISSION_BPS): number {
  if (!Number.isFinite(notional) || notional <= 0 || !Number.isFinite(commissionBps) || commissionBps <= 0) {
    return 0;
  }
  return Math.ceil((notional * commissionBps) / 10_000);
}

/**
 * 국내주식 매도 증권거래세를 계산한다.
 * 주식 0.20%(20 bps, 원 미만 절사), ETF 0%로 shared/contracts.ts의 calcKrStockTax와 일치한다.
 */
export function calcSellTax(notional: number, isEtf: boolean): number {
  if (!Number.isFinite(notional) || notional <= 0 || isEtf) return 0;
  return Math.floor(notional * KR_STOCK_SELL_TAX_RATE);
}

/**
 * KRX ±30% 상하한가 도달·근접으로 인한 체결 불가 여부를 판정한다.
 * - 매수(buy): 전일 종가 대비 +30% 상한가 근접/도달 시 매도 호가 부재로 체결 불가
 * - 매도(sell): 전일 종가 대비 -30% 하한가 근접/도달 시 매수 호가 부재로 체결 불가
 */
export function isPriceLimitBlocked(
  prevClose: number,
  openPrice: number,
  side: OrderSide,
  limitPct = 0.3,
  proximityBuffer = 0.005,
): boolean {
  if (!Number.isFinite(prevClose) || prevClose <= 0 || !Number.isFinite(openPrice) || openPrice <= 0) {
    return false;
  }
  const threshold = Math.max(0.01, limitPct - proximityBuffer);
  const ret = openPrice / prevClose - 1;
  if (side === 'buy') return ret >= threshold;
  return ret <= -threshold;
}

/** 체결 단가·비용 계산 입력. */
export interface FillPriceInput {
  side: OrderSide;
  referencePrice: number;
  qty: number;
  isEtf: boolean;
  /** 일간 수익률 표준편차(비연율화 소수, 예: 0.02 = 2%). */
  dailyVol: number;
  /** 최근 20거래일 평균 거래대금(원). */
  advNotional: number;
  config?: Partial<FrictionConfig>;
}

/** 체결 단가·비용 계산 출력. */
export interface FillPriceResult {
  fillPrice: number;
  notional: number;
  cost: CostBreakdown;
}

/**
 * 반스프레드 + 제곱근 시장 충격(k * sigma * sqrt(Q / ADV20)) + 호가단위 반올림 + 수수료 + 매도세를
 * 통합 산출하여 체결 단가와 거래별 비용 내역을 반환한다.
 */
export function computeFillPriceAndCost(input: FillPriceInput): FillPriceResult {
  const cfg = resolveFrictionConfig(input.config);
  const mult = Math.max(0, Number.isFinite(cfg.costMultiplier) ? cfg.costMultiplier : 1);
  const qty = Math.max(0, Math.floor(input.qty));
  const ref = input.referencePrice;
  const frictionVersion = computeFrictionVersion(cfg);

  if (!Number.isFinite(ref) || ref <= 0 || qty <= 0) {
    return {
      fillPrice: Number.isFinite(ref) && ref > 0 ? ref : 1,
      notional: 0,
      cost: {
        commission: 0,
        tax: 0,
        slippage: 0,
        totalCost: 0,
        impactBps: 0,
        spreadBps: 0,
        frictionVersion,
      },
    };
  }

  const baseSpreadBps = input.isEtf ? cfg.etfHalfSpreadBps : cfg.halfSpreadBps;
  const spreadBps = baseSpreadBps * mult;

  const orderNotional = ref * qty;
  const participation =
    Number.isFinite(input.advNotional) && input.advNotional > 0
      ? Math.min(1, orderNotional / input.advNotional)
      : 0.05;
  const sigma = Number.isFinite(input.dailyVol) && input.dailyVol > 0 ? input.dailyVol : 0.02;
  const rawImpactRatio = cfg.impactCoeff * sigma * Math.sqrt(participation) * mult;
  const impactRatio = Math.min(0.15, Math.max(0, rawImpactRatio));
  const impactBps = impactRatio * 10_000;

  const totalSlipRatio = Math.min(0.2, spreadBps / 10_000 + impactRatio);
  const rawFill =
    input.side === 'buy'
      ? ref * (1 + totalSlipRatio)
      : ref * Math.max(0.01, 1 - totalSlipRatio);

  const fillPrice = cfg.applyTickRounding
    ? roundToKrxTick(rawFill, input.isEtf, input.side === 'buy' ? 'up' : 'down')
    : rawFill;

  const notional = fillPrice * qty;
  const commission = calcCommission(notional, cfg.commissionBps * mult);
  const baseTax =
    input.side === 'sell' && cfg.applySellTax ? calcSellTax(notional, input.isEtf) : 0;
  const tax = mult === 1 ? baseTax : Math.floor(baseTax * mult);
  const slippage = Math.abs(fillPrice - ref) * qty;
  const totalCost = commission + tax + slippage;

  return {
    fillPrice,
    notional,
    cost: {
      commission,
      tax,
      slippage,
      totalCost,
      impactBps,
      spreadBps,
      frictionVersion,
    },
  };
}
