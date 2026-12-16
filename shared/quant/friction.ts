/**
 * B군 시장 물리(KRX 호가단위 · 증권거래세 · 수수료 · 스프레드+제곱근 충격 슬리피지 · ±30% 상하한가) 모듈.
 * 연구·시뮬레이션의 기본 경로에서는 본 시장 물리를 우회하거나 임의로 완화할 수 없다.
 */
import type {
  CostBreakdown,
  ExecutionTradeRef,
  FrictionConfig,
  OrderSide,
  RawExecutionEvidence,
  RawExecutionVerificationResult,
} from './types.ts';

/** KRX 호가단위 자산 분류(`'stock'`: 코스피·코스닥 주식, `'etf'`: 국내 상장 ETF). */
export type KrxAssetKind = 'stock' | 'etf';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** Node 24와 브라우저 번들 양쪽에서 외부 의존성 없이 동일하게 동작하는 RFC 6234 SHA-256 해시 계산기. */
function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  return Array.from(H, (v) => v.toString(16).padStart(8, '0')).join('');
}

/** 실행일 원가격/KRX 시장 물리 대조 기본 최소 표본 수. */
export const MIN_RAW_EXECUTION_SAMPLES = 10;

/** 기본 매매 수수료율(1.5 bps, shared/contracts.ts DEMO_FEE_BPS와 동일). */
export const DEFAULT_COMMISSION_BPS = 1.5;

/** 2026년 기준 국내주식 매도 증권거래세율(0.20%, ETF 면제, 원 미만 절사). */
export const KR_STOCK_SELL_TAX_RATE = 0.002;

/** B군 시장 물리 기본 ADV20 최대 참여율 상한(20%). */
export const DEFAULT_MAX_ADV_PARTICIPATION = 0.2;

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
  maxAdvParticipation: DEFAULT_MAX_ADV_PARTICIPATION,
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
    maxAdvParticipation:
      partial?.maxAdvParticipation ?? DEFAULT_FRICTION_CONFIG.maxAdvParticipation,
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
    maxAdvParticipation: config.maxAdvParticipation,
  });
  const digest = sha256Hex(payload).slice(0, 12);
  return `${BASE_FRICTION_VERSION}:${digest}`;
}

/**
 * 시뮬레이션에 적용된 마찰 설정이 B군 표준(DEFAULT_FRICTION_CONFIG)보다 완화되었거나
 * frictionVersion이 변조·불일치하는지 검사한다.
 * costMultiplier >= 1이면서 모든 B군 마찰 계수가 표준 이상(보수적·스트레스 설정)이면 허용한다.
 */
export function isFrictionRelaxed(
  config: FrictionConfig | undefined,
  frictionVersion: string | undefined,
): { relaxed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!config || typeof config !== 'object') {
    return { relaxed: true, reasons: ['frictionConfig가 누락되었습니다.'] };
  }
  if (config.applySellTax !== true) reasons.push('applySellTax가 비활성화되었습니다.');
  if (config.applyPriceLimits !== true) reasons.push('applyPriceLimits가 비활성화되었습니다.');
  if (config.applyTickRounding !== true) reasons.push('applyTickRounding이 비활성화되었습니다.');
  if (!Number.isFinite(config.costMultiplier) || config.costMultiplier < DEFAULT_FRICTION_CONFIG.costMultiplier) {
    reasons.push(`costMultiplier(${String(config.costMultiplier)})가 B군 표준(1) 미만입니다.`);
  }
  if (!Number.isFinite(config.commissionBps) || config.commissionBps < DEFAULT_FRICTION_CONFIG.commissionBps) {
    reasons.push(`commissionBps(${String(config.commissionBps)})가 B군 표준(${DEFAULT_FRICTION_CONFIG.commissionBps}) 미만입니다.`);
  }
  if (!Number.isFinite(config.halfSpreadBps) || config.halfSpreadBps < DEFAULT_FRICTION_CONFIG.halfSpreadBps) {
    reasons.push(`halfSpreadBps(${String(config.halfSpreadBps)})가 B군 표준(${DEFAULT_FRICTION_CONFIG.halfSpreadBps}) 미만입니다.`);
  }
  if (!Number.isFinite(config.etfHalfSpreadBps) || config.etfHalfSpreadBps < DEFAULT_FRICTION_CONFIG.etfHalfSpreadBps) {
    reasons.push(`etfHalfSpreadBps(${String(config.etfHalfSpreadBps)})가 B군 표준(${DEFAULT_FRICTION_CONFIG.etfHalfSpreadBps}) 미만입니다.`);
  }
  if (!Number.isFinite(config.impactCoeff) || config.impactCoeff < DEFAULT_FRICTION_CONFIG.impactCoeff) {
    reasons.push(`impactCoeff(${String(config.impactCoeff)})가 B군 표준(${DEFAULT_FRICTION_CONFIG.impactCoeff}) 미만입니다.`);
  }
  if (
    !Number.isFinite(config.advLookback) ||
    !Number.isInteger(config.advLookback) ||
    config.advLookback !== DEFAULT_FRICTION_CONFIG.advLookback
  ) {
    reasons.push(
      `advLookback(${String(config.advLookback)})가 B군 표준(${DEFAULT_FRICTION_CONFIG.advLookback}일)과 일치하지 않습니다.`,
    );
  }
  if (!Number.isFinite(config.volLookback) || !Number.isInteger(config.volLookback) || config.volLookback < 2) {
    reasons.push(`volLookback(${String(config.volLookback)})가 유효하지 않습니다.`);
  }
  if (
    !Number.isFinite(config.maxAdvParticipation) ||
    config.maxAdvParticipation <= 0 ||
    config.maxAdvParticipation > DEFAULT_FRICTION_CONFIG.maxAdvParticipation
  ) {
    reasons.push(
      `maxAdvParticipation(${String(config.maxAdvParticipation)})가 B군 상한(${DEFAULT_FRICTION_CONFIG.maxAdvParticipation})을 초과하거나 무효입니다.`,
    );
  }
  const expectedVersion = computeFrictionVersion(config);
  if (typeof frictionVersion !== 'string' || frictionVersion !== expectedVersion) {
    reasons.push(`frictionVersion 불일치(expected=${expectedVersion}, actual=${String(frictionVersion)}).`);
  }
  return { relaxed: reasons.length > 0, reasons };
}

/**
 * 2023년 KRX 개정 통합 호가단위표(코스피·코스닥 공통 주식 / 국내 상장 ETF)에 따른 호가단위(원)를 반환한다.
 * - 주식(`false` | `'stock'`, 기본값): <2,000(1), <5,000(5), <20,000(10), <50,000(50), <200,000(100), <500,000(500), >=500,000(1,000)
 * - ETF(`true` | `'etf'`): <2,000(1), >=2,000(5)
 * - 비유한수(`NaN`, `±Infinity`) 또는 `<= 0` 입력은 최소 호가단위 `1`로 안전 폴백한다.
 */
export function krxTickSize(price: number, isEtfOrKind: boolean | KrxAssetKind = false): number {
  if (!Number.isFinite(price) || price < 2_000) return 1;
  if (isEtfOrKind === true || isEtfOrKind === 'etf') return 5;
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

/**
 * 슬리피지 및 호가단위 반올림이 완료된 최종 체결가가 전일 종가 대비 ±30% KRX 가격제한폭 이내인지 검증한다.
 */
export function isWithinKrxPriceLimitBand(
  prevClose: number,
  fillPrice: number,
  limitPct = 0.3,
): boolean {
  if (!Number.isFinite(prevClose) || prevClose <= 0 || !Number.isFinite(fillPrice) || fillPrice <= 0) {
    return false;
  }
  const upper = prevClose * (1 + limitPct) + 1e-9;
  const lower = prevClose * (1 - limitPct) - 1e-9;
  return fillPrice <= upper && fillPrice >= lower;
}

/**
 * 일평균 거래대금(ADV) 대비 B군 물리 최대 참여율(기본 20%)을 초과하지 않도록 주문 수량을 상한 절사한다.
 */
export function capQtyByAdvParticipation(
  qty: number,
  referencePrice: number,
  advNotional: number,
  maxAdvParticipation = DEFAULT_MAX_ADV_PARTICIPATION,
): number {
  const cleanQty = Math.max(0, Math.floor(qty));
  if (cleanQty <= 0) return 0;
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) return 0;
  if (!Number.isFinite(maxAdvParticipation) || maxAdvParticipation <= 0) return 0;
  if (!Number.isFinite(advNotional)) return 0;
  if (advNotional <= 0) return 0;
  const maxNotional = advNotional * maxAdvParticipation;
  const maxUnits = Math.floor((maxNotional + 1e-9) / referencePrice);
  return Math.min(cleanQty, Math.max(0, maxUnits));
}

/** 원가격/KRX 시장 물리 대조 검증 추가 옵션. */
export interface RawExecutionVerificationOptions {
  /** 평가 구간 총 체결 건수(선택: 지정 시 evalTrades.length와 정확히 일치해야 함). */
  evalTradeCount?: number;
  /** 평가 구간 실제 체결 목록((date, code, side, qty) 4-튜플 실대조 필수, 빈 배열·미제공 시 거부). */
  evalTrades?: readonly ExecutionTradeRef[];
}

/**
 * PromotionGuard용 구조화된 실행일 원가격/조정계수 및 KRX 시장 물리(호가단위·±30% 가격제한·매도세) 대조 검증기.
 * - evalTrades가 비어 있거나 미제공이면 실대조 0건 통과 우회를 막기 위해 즉시 거부한다.
 * - 최소 실대조 표본 수: Math.min(10, evalTrades.length)건 이상(0건 불가, 평가 체결 >= 10건이면 최소 10건 이상).
 * - evalTradeCount가 지정되면 evalTrades.length와 정확히 일치해야 한다.
 * - 모든 표본의 (date, code, side, qty) 4-튜플이 실제 평가 구간 체결 목록(evalTrades)과 1:1 멀티셋 대조 일치해야 하며,
 *   원가격/조정계수 유한 양수, 조정계수 정합성, KRX 호가·±30% 가격제한·매도세 함수 연동을 전부 통과해야 한다.
 */
export function verifyRawExecutionEvidence(
  evidence: RawExecutionEvidence | undefined | null,
  options: RawExecutionVerificationOptions = {},
): RawExecutionVerificationResult {
  const failures: string[] = [];

  let evalTradeCountValid = true;
  if (options.evalTradeCount !== undefined) {
    if (!Number.isInteger(options.evalTradeCount) || options.evalTradeCount < 1) {
      evalTradeCountValid = false;
      failures.push(`evalTradeCount(${String(options.evalTradeCount)})는 1 이상의 유한 정수여야 합니다.`);
    }
  }

  let evalKeyCounts: Map<string, number> | null = null;
  let requiredSamples = MIN_RAW_EXECUTION_SAMPLES;
  if (!Array.isArray(options.evalTrades) || options.evalTrades.length === 0) {
    failures.push('평가 구간 체결 목록(evalTrades)이 제공되지 않았거나 비어 있습니다(0건 실대조 불가).');
  } else {
    evalKeyCounts = new Map<string, number>();
    for (let i = 0; i < options.evalTrades.length; i++) {
      const tr = options.evalTrades[i];
      if (
        !tr ||
        typeof tr !== 'object' ||
        typeof tr.date !== 'string' ||
        tr.date.length === 0 ||
        tr.date !== tr.date.trim() ||
        typeof tr.code !== 'string' ||
        tr.code.length === 0 ||
        tr.code !== tr.code.trim() ||
        (tr.side !== 'buy' && tr.side !== 'sell') ||
        typeof tr.qty !== 'number' ||
        !Number.isSafeInteger(tr.qty) ||
        tr.qty <= 0
      ) {
        failures.push(`evalTrades[${i}]: 유효한 (date, code, side, qty) 객체가 아닙니다.`);
        continue;
      }
      const key = JSON.stringify([tr.date, tr.code, tr.side, tr.qty]);
      evalKeyCounts.set(key, (evalKeyCounts.get(key) ?? 0) + 1);
    }
    if (
      options.evalTradeCount !== undefined &&
      evalTradeCountValid &&
      options.evalTradeCount !== options.evalTrades.length
    ) {
      failures.push(
        `evalTradeCount(${options.evalTradeCount})가 evalTrades 길이(${options.evalTrades.length})와 일치하지 않습니다.`,
      );
    }
    requiredSamples = Math.min(MIN_RAW_EXECUTION_SAMPLES, options.evalTrades.length);
  }

  if (!evidence || typeof evidence !== 'object' || !Array.isArray(evidence.samples) || evidence.samples.length === 0) {
    failures.push(`실행일 원주가 검증 표본(samples)이 최소 ${requiredSamples}건 이상 필요합니다.`);
    return {
      passed: false,
      checkedSamples: 0,
      requiredSamples,
      matchedEvalTradeCount: 0,
      tickAlignedCount: 0,
      priceLimitValidCount: 0,
      sellTaxValidCount: 0,
      failures,
    };
  }

  if (evidence.samples.length < requiredSamples) {
    failures.push(
      `실행일 원주가 검증 표본 수(${evidence.samples.length})가 최소 요구 표본 수(${requiredSamples}) 미만입니다.`,
    );
  }

  let tickAlignedCount = 0;
  let priceLimitValidCount = 0;
  let sellTaxValidCount = 0;
  let matchedEvalTradeCount = 0;

  for (let i = 0; i < evidence.samples.length; i++) {
    const s = evidence.samples[i];
    const prefix = `samples[${i}]`;
    if (!s || typeof s !== 'object') {
      failures.push(`${prefix}: 유효한 표본 객체가 아닙니다.`);
      continue;
    }
    if (
      typeof s.date !== 'string' ||
      s.date.length === 0 ||
      s.date !== s.date.trim() ||
      typeof s.code !== 'string' ||
      s.code.length === 0 ||
      s.code !== s.code.trim()
    ) {
      failures.push(`${prefix}: date/code 문자열이 비어 있거나 공백을 포함하고 있습니다.`);
      continue;
    }
    if (s.side !== 'buy' && s.side !== 'sell') {
      failures.push(`${prefix}: side는 'buy' 또는 'sell'이어야 합니다.`);
      continue;
    }
    if (typeof s.isEtf !== 'boolean') {
      failures.push(`${prefix}: isEtf boolean 값이 필요합니다.`);
      continue;
    }
    if (
      !Number.isFinite(s.rawPrice) ||
      s.rawPrice <= 0 ||
      !Number.isFinite(s.adjustedPrice) ||
      s.adjustedPrice <= 0 ||
      !Number.isFinite(s.adjustmentFactor) ||
      s.adjustmentFactor <= 0 ||
      !Number.isFinite(s.prevRawClose) ||
      s.prevRawClose <= 0 ||
      typeof s.qty !== 'number' ||
      !Number.isSafeInteger(s.qty) ||
      s.qty <= 0 ||
      !Number.isFinite(s.reportedSellTax) ||
      s.reportedSellTax < 0
    ) {
      failures.push(`${prefix}: 원가격·수정주가·조정계수·전일종가·수량·세금 값이 유한 양수/정수 조건을 위반했습니다.`);
      continue;
    }

    const sampleKey = JSON.stringify([s.date, s.code, s.side, s.qty]);

    if (evalKeyCounts !== null) {
      const remaining = evalKeyCounts.get(sampleKey) ?? 0;
      if (remaining > 0) {
        evalKeyCounts.set(sampleKey, remaining - 1);
        matchedEvalTradeCount += 1;
      } else {
        failures.push(
          `${prefix}: 평가 구간 체결 목록(evalTrades)에 일치하지 않거나 중복 초과된 표본(${s.date}, ${s.code}, ${s.side}, qty=${s.qty})입니다.`,
        );
      }
    }

    // 수정주가 = 원주가 × 조정계수 정합성(허용 상대오차 0.1%)
    const expectedAdj = s.rawPrice * s.adjustmentFactor;
    const relErr = Math.abs(expectedAdj - s.adjustedPrice) / Math.max(1, s.adjustedPrice);
    if (relErr > 1e-3) {
      failures.push(
        `${prefix}: 조정계수 불일치(rawPrice*factor=${expectedAdj.toFixed(4)}, adjustedPrice=${s.adjustedPrice}).`,
      );
    }

    // KRX 호가단위 정합성 검증
    const alignedTick = roundToKrxTick(s.rawPrice, s.isEtf, 'nearest');
    if (Math.abs(s.rawPrice - alignedTick) <= 1e-9) {
      tickAlignedCount += 1;
    } else {
      failures.push(`${prefix}: 원가격(${s.rawPrice})이 KRX 호가단위(${krxTickSize(s.rawPrice, s.isEtf)}원)에 맞지 않습니다.`);
    }

    // KRX ±30% 가격제한폭 및 체결 가능 여부 검증
    const inBand = isWithinKrxPriceLimitBand(s.prevRawClose, s.rawPrice);
    const blocked = isPriceLimitBlocked(s.prevRawClose, s.rawPrice, s.side);
    if (inBand && !blocked) {
      priceLimitValidCount += 1;
    } else {
      failures.push(`${prefix}: 원가격(${s.rawPrice})이 전일종가(${s.prevRawClose}) 대비 ±30% 상하한가 제한을 위반했습니다.`);
    }

    // KRX 증권거래세 검증(주식 매도 0.20%, ETF·매수 0원)
    const expectedTax = s.side === 'sell' ? calcSellTax(s.rawPrice * s.qty, s.isEtf) : 0;
    if (s.reportedSellTax === expectedTax) {
      sellTaxValidCount += 1;
    } else {
      failures.push(`${prefix}: 매도세 불일치(expected=${expectedTax}, reported=${s.reportedSellTax}).`);
    }
  }

  if (evalKeyCounts !== null && matchedEvalTradeCount < requiredSamples) {
    failures.push(
      `평가 구간 체결(evalTrades)과 실제 대조 일치한 표본 수(${matchedEvalTradeCount})가 최소 요구 표본 수(${requiredSamples}) 미만입니다.`,
    );
  }

  return {
    passed:
      evalKeyCounts !== null &&
      evidence.samples.length >= requiredSamples &&
      matchedEvalTradeCount >= requiredSamples &&
      matchedEvalTradeCount >= 1 &&
      failures.length === 0,
    checkedSamples: evidence.samples.length,
    requiredSamples,
    matchedEvalTradeCount,
    tickAlignedCount,
    priceLimitValidCount,
    sellTaxValidCount,
    failures,
  };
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
