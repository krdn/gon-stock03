/**
 * 전략 게놈(StrategyGenomeV1) 무의존성 엄격 검증기 · 결정론 정규화 · 내용 주소 해시 · 레거시 양방향 어댑터 모듈.
 * 외부 스키마 라이브러리(zod 등) 없이 순수 TypeScript로 모든 파라미터 경계와 비허용 필드를 검증한다.
 */
import { createHash } from 'node:crypto';
import {
  GUARDRAIL_KINDS,
  type AdaptiveGuardrailRule,
  type EnsembleMemberSpec,
  type ExecutionSpec,
  type GuardrailKind,
  type GuardrailOrigin,
  type LegacyExitOverlay,
  type LegacyPortfolioSignalSpec,
  type LegacyProjectionResult,
  type LegacySingleSignalSpec,
  type RiskPolicyGenome,
  type SignalSpec,
  type SizingSpec,
  type StrategyFamily,
  type StrategyGenomeV1,
  type UniverseSpec,
} from './types.ts';

/** 앙상블 최대 구성원 수. */
export const MAX_ENSEMBLE_MEMBERS = 6;
/** 앙상블 최대 중첩 깊이(루트 0 기준). */
export const MAX_ENSEMBLE_DEPTH = 2;
/** 허용 최대 가드레일 규칙 수. */
export const MAX_GUARDRAIL_RULES = 8;

/** 최상위 및 모든 중첩 객체에서 절대 거부하는 보안·치팅 방지 금지 키 목록. */
export const FORBIDDEN_GENOME_KEYS: ReadonlySet<string> = new Set([
  'executionApproval',
  'costOverride',
  'scoreWeights',
  'live',
  'liveTrading',
  'realAccount',
  'bypassHardGates',
  'bypassFriction',
  'overrideTax',
  'overrideSlippage',
  'overrideFee',
  'brokerCredentials',
  'kisSecret',
  'apiKey',
  'saveTradingDraft',
  '__proto__',
  'constructor',
  'prototype',
]);

const CODE_REGEX = /^[0-9A-Z]{6}$/;
const GUARDRAIL_SET: ReadonlySet<string> = new Set(GUARDRAIL_KINDS);
const GUARDRAIL_ORIGINS: ReadonlySet<string> = new Set<GuardrailOrigin>([
  'manual_preset',
  'legacy_overlay',
  'induced',
  'ablated_survivor',
]);
const FAILURE_CLUSTERS: ReadonlySet<string> = new Set([
  'TAIL',
  'DD_CLUST',
  'RUIN',
  'OVERTRADE',
  'FRICTION',
  'GAP',
]);

const LEGACY_SINGLE_KINDS: ReadonlySet<string> = new Set([
  'volatility_breakout',
  'ma_crossover',
  'donchian_breakout',
  'rsi2_pullback',
  'macd_momentum',
  'adx_dmi_trend',
  'bollinger_squeeze',
  'ttm_squeeze',
  'bollinger_percent_b',
  'low_volume_pullback',
  'disparity_reversion',
]);

const LEGACY_PORTFOLIO_KINDS: ReadonlySet<string> = new Set([
  'dual_momentum',
  'faber_gtaa',
  'krx_sector_rs',
  'clenow_momentum',
  'price_regime',
]);

const P1_KINDS: ReadonlySet<string> = new Set([
  'ts_momentum',
  'zscore_reversion',
  'ibs_reversion',
  'ensemble',
]);

/** 게놈 검증 반환 타입. */
export type GenomeValidationResult =
  | { ok: true; genome: StrategyGenomeV1 }
  | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNum(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${path}: 허용되지 않은 필드 '${key}'가 포함되어 있습니다.`);
    }
  }
}

/**
 * 전체 입력 트리에서 순환 참조와 금지 필드(executionApproval, costOverride, scoreWeights 등)를 사전 탐지한다.
 */
function scanForbiddenAndCycles(
  value: unknown,
  path: string,
  ancestors: WeakSet<object>,
  errors: string[],
): void {
  if (typeof value !== 'object' || value === null) return;
  if (ancestors.has(value)) {
    errors.push(`${path}: 순환 참조가 감지되었습니다.`);
    return;
  }
  ancestors.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanForbiddenAndCycles(value[i], `${path}[${i}]`, ancestors, errors);
    }
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_GENOME_KEYS.has(key)) {
        errors.push(`${path}.${key}: 금지된 보안/정책 우회 필드입니다.`);
      }
      scanForbiddenAndCycles((value as Record<string, unknown>)[key], `${path}.${key}`, ancestors, errors);
    }
  }
  ancestors.delete(value);
}

function validateCodeList(
  raw: unknown,
  min: number,
  max: number,
  path: string,
  errors: string[],
): string[] {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) {
    errors.push(`${path}: 종목 코드는 ${min}~${max}개의 배열이어야 합니다.`);
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== 'string' || !CODE_REGEX.test(item)) {
      errors.push(`${path}[${i}]: 6자리 영숫자 종목 코드가 아닙니다.`);
      continue;
    }
    if (seen.has(item)) {
      errors.push(`${path}[${i}]: 중복된 종목 코드(${item})입니다.`);
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function validatePortfolioCommon(
  obj: Record<string, unknown>,
  path: string,
  errors: string[],
): { assets: string[]; safeAsset: string | null } {
  const assets = validateCodeList(obj.assets, 2, 6, `${path}.assets`, errors);
  let safeAsset: string | null = null;
  if (obj.safeAsset !== null) {
    if (typeof obj.safeAsset !== 'string' || !CODE_REGEX.test(obj.safeAsset)) {
      errors.push(`${path}.safeAsset: null 또는 6자리 종목 코드여야 합니다.`);
    } else if (assets.includes(obj.safeAsset)) {
      errors.push(`${path}.safeAsset: 위험 자산 목록과 중복될 수 없습니다.`);
    } else {
      safeAsset = obj.safeAsset;
    }
  }
  if (!isIntInRange(obj.rebalanceDays, 5, 60)) {
    errors.push(`${path}.rebalanceDays: 5~60 정수여야 합니다.`);
  }
  return { assets, safeAsset };
}

function validateSignal(
  raw: unknown,
  path: string,
  depth: number,
  errors: string[],
): void {
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    errors.push(`${path}: 신호 객체와 kind 문자열이 필요합니다.`);
    return;
  }

  switch (raw.kind) {
    case 'volatility_breakout': {
      checkAllowedKeys(raw, new Set(['kind', 'k', 'useAdaptiveNoise', 'noiseLookback', 'trendMaPeriod', 'holdDays']), path, errors);
      if (!isFiniteNum(raw.k, 0.1, 1)) errors.push(`${path}.k: 0.1~1 범위여야 합니다.`);
      if (typeof raw.useAdaptiveNoise !== 'boolean') errors.push(`${path}.useAdaptiveNoise: boolean이어야 합니다.`);
      if (!isIntInRange(raw.noiseLookback, 5, 60)) errors.push(`${path}.noiseLookback: 5~60 정수여야 합니다.`);
      if (!isIntInRange(raw.trendMaPeriod, 5, 200)) errors.push(`${path}.trendMaPeriod: 5~200 정수여야 합니다.`);
      if (!isIntInRange(raw.holdDays, 1, 10)) errors.push(`${path}.holdDays: 1~10 정수여야 합니다.`);
      return;
    }
    case 'ma_crossover': {
      checkAllowedKeys(raw, new Set(['kind', 'maType', 'fast', 'slow', 'regimePeriod', 'minRelativeVolume']), path, errors);
      if (raw.maType !== 'sma' && raw.maType !== 'ema') errors.push(`${path}.maType: 'sma' 또는 'ema'여야 합니다.`);
      if (!isIntInRange(raw.fast, 2, 60)) errors.push(`${path}.fast: 2~60 정수여야 합니다.`);
      if (!isIntInRange(raw.slow, 3, 120)) errors.push(`${path}.slow: 3~120 정수여야 합니다.`);
      if (typeof raw.fast === 'number' && typeof raw.slow === 'number' && raw.fast >= raw.slow) {
        errors.push(`${path}: fast는 slow보다 작아야 합니다.`);
      }
      if (raw.regimePeriod !== undefined && raw.regimePeriod !== null && !isIntInRange(raw.regimePeriod, 20, 240)) {
        errors.push(`${path}.regimePeriod: 20~240 정수 또는 null이어야 합니다.`);
      }
      if (raw.minRelativeVolume !== undefined && !isFiniteNum(raw.minRelativeVolume, 0, 5)) {
        errors.push(`${path}.minRelativeVolume: 0~5 범위여야 합니다.`);
      }
      return;
    }
    case 'donchian_breakout': {
      checkAllowedKeys(raw, new Set(['kind', 'entryLookback', 'exitLookback', 'volumeMultiplier']), path, errors);
      if (!isIntInRange(raw.entryLookback, 10, 120)) errors.push(`${path}.entryLookback: 10~120 정수여야 합니다.`);
      if (!isIntInRange(raw.exitLookback, 3, 60)) errors.push(`${path}.exitLookback: 3~60 정수여야 합니다.`);
      if (typeof raw.entryLookback === 'number' && typeof raw.exitLookback === 'number' && raw.exitLookback >= raw.entryLookback) {
        errors.push(`${path}: exitLookback은 entryLookback보다 작아야 합니다.`);
      }
      if (!isFiniteNum(raw.volumeMultiplier, 0.5, 5)) errors.push(`${path}.volumeMultiplier: 0.5~5 범위여야 합니다.`);
      return;
    }
    case 'rsi2_pullback': {
      checkAllowedKeys(raw, new Set(['kind', 'rsiPeriod', 'oversoldThreshold', 'longTrendMa', 'exitShortMa', 'maxHoldingDays']), path, errors);
      if (!isIntInRange(raw.rsiPeriod, 2, 5)) errors.push(`${path}.rsiPeriod: 2~5 정수여야 합니다.`);
      if (!isFiniteNum(raw.oversoldThreshold, 2, 25)) errors.push(`${path}.oversoldThreshold: 2~25 범위여야 합니다.`);
      if (!isIntInRange(raw.longTrendMa, 60, 240)) errors.push(`${path}.longTrendMa: 60~240 정수여야 합니다.`);
      if (!isIntInRange(raw.exitShortMa, 3, 10)) errors.push(`${path}.exitShortMa: 3~10 정수여야 합니다.`);
      if (!isIntInRange(raw.maxHoldingDays, 3, 20)) errors.push(`${path}.maxHoldingDays: 3~20 정수여야 합니다.`);
      return;
    }
    case 'macd_momentum': {
      checkAllowedKeys(raw, new Set(['kind', 'fastPeriod', 'slowPeriod', 'signalPeriod', 'requireZeroLineAbove']), path, errors);
      if (!isIntInRange(raw.fastPeriod, 3, 30)) errors.push(`${path}.fastPeriod: 3~30 정수여야 합니다.`);
      if (!isIntInRange(raw.slowPeriod, 10, 100)) errors.push(`${path}.slowPeriod: 10~100 정수여야 합니다.`);
      if (!isIntInRange(raw.signalPeriod, 3, 30)) errors.push(`${path}.signalPeriod: 3~30 정수여야 합니다.`);
      if (typeof raw.fastPeriod === 'number' && typeof raw.slowPeriod === 'number' && raw.fastPeriod >= raw.slowPeriod) {
        errors.push(`${path}: fastPeriod는 slowPeriod보다 작아야 합니다.`);
      }
      if (typeof raw.requireZeroLineAbove !== 'boolean') errors.push(`${path}.requireZeroLineAbove: boolean이어야 합니다.`);
      return;
    }
    case 'adx_dmi_trend': {
      checkAllowedKeys(raw, new Set(['kind', 'diPeriod', 'adxThreshold']), path, errors);
      if (!isIntInRange(raw.diPeriod, 7, 30)) errors.push(`${path}.diPeriod: 7~30 정수여야 합니다.`);
      if (!isFiniteNum(raw.adxThreshold, 15, 40)) errors.push(`${path}.adxThreshold: 15~40 범위여야 합니다.`);
      return;
    }
    case 'bollinger_squeeze': {
      checkAllowedKeys(raw, new Set(['kind', 'period', 'stdDevMultiplier', 'squeezeLookback', 'squeezePercentile']), path, errors);
      if (!isIntInRange(raw.period, 10, 60)) errors.push(`${path}.period: 10~60 정수여야 합니다.`);
      if (!isFiniteNum(raw.stdDevMultiplier, 1.5, 3)) errors.push(`${path}.stdDevMultiplier: 1.5~3 범위여야 합니다.`);
      if (!isIntInRange(raw.squeezeLookback, 20, 120)) errors.push(`${path}.squeezeLookback: 20~120 정수여야 합니다.`);
      if (!isFiniteNum(raw.squeezePercentile, 10, 50)) errors.push(`${path}.squeezePercentile: 10~50 범위여야 합니다.`);
      return;
    }
    case 'ttm_squeeze': {
      checkAllowedKeys(raw, new Set(['kind', 'period', 'bbMult', 'kcMult']), path, errors);
      if (!isIntInRange(raw.period, 14, 30)) errors.push(`${path}.period: 14~30 정수여야 합니다.`);
      if (!isFiniteNum(raw.bbMult, 1.5, 2.5)) errors.push(`${path}.bbMult: 1.5~2.5 범위여야 합니다.`);
      if (!isFiniteNum(raw.kcMult, 1, 2.5)) errors.push(`${path}.kcMult: 1~2.5 범위여야 합니다.`);
      return;
    }
    case 'bollinger_percent_b': {
      checkAllowedKeys(raw, new Set(['kind', 'bbPeriod', 'bbStdDev', 'rsiPeriod', 'rsiOversold', 'exitPercentB']), path, errors);
      if (!isIntInRange(raw.bbPeriod, 14, 30)) errors.push(`${path}.bbPeriod: 14~30 정수여야 합니다.`);
      if (!isFiniteNum(raw.bbStdDev, 1.8, 2.5)) errors.push(`${path}.bbStdDev: 1.8~2.5 범위여야 합니다.`);
      if (!isIntInRange(raw.rsiPeriod, 7, 21)) errors.push(`${path}.rsiPeriod: 7~21 정수여야 합니다.`);
      if (!isFiniteNum(raw.rsiOversold, 20, 40)) errors.push(`${path}.rsiOversold: 20~40 범위여야 합니다.`);
      if (!isFiniteNum(raw.exitPercentB, 0.4, 1)) errors.push(`${path}.exitPercentB: 0.4~1 범위여야 합니다.`);
      return;
    }
    case 'low_volume_pullback': {
      checkAllowedKeys(raw, new Set(['kind', 'pullbackDays', 'maxVolumeRatio', 'trendFastMa', 'trendSlowMa']), path, errors);
      if (!isIntInRange(raw.pullbackDays, 2, 7)) errors.push(`${path}.pullbackDays: 2~7 정수여야 합니다.`);
      if (!isFiniteNum(raw.maxVolumeRatio, 0.3, 0.9)) errors.push(`${path}.maxVolumeRatio: 0.3~0.9 범위여야 합니다.`);
      if (!isIntInRange(raw.trendFastMa, 10, 30)) errors.push(`${path}.trendFastMa: 10~30 정수여야 합니다.`);
      if (!isIntInRange(raw.trendSlowMa, 40, 120)) errors.push(`${path}.trendSlowMa: 40~120 정수여야 합니다.`);
      if (typeof raw.trendFastMa === 'number' && typeof raw.trendSlowMa === 'number' && raw.trendFastMa >= raw.trendSlowMa) {
        errors.push(`${path}: trendFastMa는 trendSlowMa보다 작아야 합니다.`);
      }
      return;
    }
    case 'disparity_reversion': {
      checkAllowedKeys(raw, new Set(['kind', 'maPeriod', 'buyDisparity', 'sellDisparity', 'stopLossPct']), path, errors);
      if (!isIntInRange(raw.maPeriod, 10, 60)) errors.push(`${path}.maPeriod: 10~60 정수여야 합니다.`);
      if (!isFiniteNum(raw.buyDisparity, 85, 97)) errors.push(`${path}.buyDisparity: 85~97 범위여야 합니다.`);
      if (!isFiniteNum(raw.sellDisparity, 98, 105)) errors.push(`${path}.sellDisparity: 98~105 범위여야 합니다.`);
      if (typeof raw.buyDisparity === 'number' && typeof raw.sellDisparity === 'number' && raw.buyDisparity >= raw.sellDisparity) {
        errors.push(`${path}: buyDisparity는 sellDisparity보다 작아야 합니다.`);
      }
      if (!isFiniteNum(raw.stopLossPct, 2, 10)) errors.push(`${path}.stopLossPct: 2~10 범위여야 합니다.`);
      return;
    }
    case 'ts_momentum': {
      checkAllowedKeys(raw, new Set(['kind', 'lookbackDays', 'skipDays', 'volLookback', 'targetAnnualVolPct', 'threshold']), path, errors);
      if (!isIntInRange(raw.lookbackDays, 10, 252)) errors.push(`${path}.lookbackDays: 10~252 정수여야 합니다.`);
      if (!isIntInRange(raw.skipDays, 0, 21)) errors.push(`${path}.skipDays: 0~21 정수여야 합니다.`);
      if (typeof raw.skipDays === 'number' && typeof raw.lookbackDays === 'number' && raw.skipDays >= raw.lookbackDays) {
        errors.push(`${path}: skipDays는 lookbackDays보다 작아야 합니다.`);
      }
      if (!isIntInRange(raw.volLookback, 10, 60)) errors.push(`${path}.volLookback: 10~60 정수여야 합니다.`);
      if (!isFiniteNum(raw.targetAnnualVolPct, 5, 60)) errors.push(`${path}.targetAnnualVolPct: 5~60 범위여야 합니다.`);
      if (!isFiniteNum(raw.threshold, -0.1, 0.2)) errors.push(`${path}.threshold: -0.1~0.2 범위여야 합니다.`);
      return;
    }
    case 'zscore_reversion': {
      checkAllowedKeys(raw, new Set(['kind', 'lookback', 'entryZ', 'exitZ', 'trendMaPeriod', 'stopZ']), path, errors);
      if (!isIntInRange(raw.lookback, 10, 120)) errors.push(`${path}.lookback: 10~120 정수여야 합니다.`);
      if (!isFiniteNum(raw.entryZ, 0.5, 4)) errors.push(`${path}.entryZ: 0.5~4 범위여야 합니다.`);
      if (!isFiniteNum(raw.exitZ, -1, 2)) errors.push(`${path}.exitZ: -1~2 범위여야 합니다.`);
      if (!isIntInRange(raw.trendMaPeriod, 20, 240)) errors.push(`${path}.trendMaPeriod: 20~240 정수여야 합니다.`);
      if (raw.stopZ !== undefined && !isFiniteNum(raw.stopZ, 1.5, 6)) {
        errors.push(`${path}.stopZ: 1.5~6 범위여야 합니다.`);
      }
      return;
    }
    case 'ibs_reversion': {
      checkAllowedKeys(raw, new Set(['kind', 'entryIbs', 'exitIbs', 'trendMaPeriod', 'maxHoldDays']), path, errors);
      if (!isFiniteNum(raw.entryIbs, 0.05, 0.4)) errors.push(`${path}.entryIbs: 0.05~0.4 범위여야 합니다.`);
      if (!isFiniteNum(raw.exitIbs, 0.5, 0.98)) errors.push(`${path}.exitIbs: 0.5~0.98 범위여야 합니다.`);
      if (typeof raw.entryIbs === 'number' && typeof raw.exitIbs === 'number' && raw.entryIbs >= raw.exitIbs) {
        errors.push(`${path}: entryIbs는 exitIbs보다 작아야 합니다.`);
      }
      if (!isIntInRange(raw.trendMaPeriod, 20, 240)) errors.push(`${path}.trendMaPeriod: 20~240 정수여야 합니다.`);
      if (!isIntInRange(raw.maxHoldDays, 1, 20)) errors.push(`${path}.maxHoldDays: 1~20 정수여야 합니다.`);
      return;
    }
    case 'ensemble': {
      checkAllowedKeys(raw, new Set(['kind', 'members', 'threshold', 'regimeWeighting']), path, errors);
      if (depth >= MAX_ENSEMBLE_DEPTH) {
        errors.push(`${path}: 앙상블 중첩 깊이 상한(${MAX_ENSEMBLE_DEPTH})을 초과했습니다.`);
        return;
      }
      if (!isFiniteNum(raw.threshold, 0.05, 1)) errors.push(`${path}.threshold: 0.05~1 범위여야 합니다.`);
      if (!Array.isArray(raw.members) || raw.members.length < 1 || raw.members.length > MAX_ENSEMBLE_MEMBERS) {
        errors.push(`${path}.members: 1~${MAX_ENSEMBLE_MEMBERS}개 구성원 배열이어야 합니다.`);
      } else {
        let weightSum = 0;
        const memberIds = new Set<string>();
        for (let i = 0; i < raw.members.length; i++) {
          const m = raw.members[i];
          const mPath = `${path}.members[${i}]`;
          if (!isRecord(m)) {
            errors.push(`${mPath}: 객체여야 합니다.`);
            continue;
          }
          checkAllowedKeys(m, new Set(['id', 'weight', 'signal']), mPath, errors);
          if (m.id !== undefined) {
            if (typeof m.id !== 'string' || m.id.length === 0) {
              errors.push(`${mPath}.id: 비어 있지 않은 문자열이어야 합니다.`);
            } else if (memberIds.has(m.id)) {
              errors.push(`${mPath}.id: 중복 구성원 ID(${m.id})입니다.`);
            } else {
              memberIds.add(m.id);
            }
          }
          if (!isFiniteNum(m.weight, 0.0001, 1)) {
            errors.push(`${mPath}.weight: (0, 1] 범위여야 합니다.`);
          } else {
            weightSum += m.weight;
          }
          if (isRecord(m.signal) && typeof m.signal.kind === 'string' && LEGACY_PORTFOLIO_KINDS.has(m.signal.kind)) {
            errors.push(`${mPath}.signal: 다종목 자산배분 규칙은 단일 주기 앙상블 구성원으로 중첩할 수 없습니다.`);
          } else {
            validateSignal(m.signal, `${mPath}.signal`, depth + 1, errors);
          }
        }
        if (Math.abs(weightSum - 1) > 1e-6) {
          errors.push(`${path}.members: 구성원 가중치 합은 1이어야 합니다(현재 ${weightSum.toFixed(6)}).`);
        }
      }
      if (raw.regimeWeighting !== undefined) {
        const rw = raw.regimeWeighting;
        const rwPath = `${path}.regimeWeighting`;
        if (!isRecord(rw)) {
          errors.push(`${rwPath}: 객체여야 합니다.`);
        } else {
          checkAllowedKeys(rw, new Set(['enabled', 'trendMaPeriod', 'volLookback', 'volThresholdAnnualPct', 'quadrantMultipliers']), rwPath, errors);
          if (typeof rw.enabled !== 'boolean') errors.push(`${rwPath}.enabled: boolean이어야 합니다.`);
          if (!isIntInRange(rw.trendMaPeriod, 20, 250)) errors.push(`${rwPath}.trendMaPeriod: 20~250 정수여야 합니다.`);
          if (!isIntInRange(rw.volLookback, 10, 60)) errors.push(`${rwPath}.volLookback: 10~60 정수여야 합니다.`);
          if (!isFiniteNum(rw.volThresholdAnnualPct, 5, 80)) errors.push(`${rwPath}.volThresholdAnnualPct: 5~80 범위여야 합니다.`);
          if (rw.quadrantMultipliers !== undefined) {
            const qm = rw.quadrantMultipliers;
            if (!isRecord(qm)) {
              errors.push(`${rwPath}.quadrantMultipliers: 객체여야 합니다.`);
            } else {
              checkAllowedKeys(qm, new Set(['bullLowVol', 'bullHighVol', 'bearLowVol', 'bearHighVol']), `${rwPath}.quadrantMultipliers`, errors);
              for (const k of ['bullLowVol', 'bullHighVol', 'bearLowVol', 'bearHighVol']) {
                if (!isFiniteNum(qm[k], 0, 1.5)) {
                  errors.push(`${rwPath}.quadrantMultipliers.${k}: 0~1.5 범위여야 합니다.`);
                }
              }
            }
          }
        }
      }
      return;
    }
    case 'dual_momentum': {
      checkAllowedKeys(raw, new Set(['kind', 'assets', 'safeAsset', 'rebalanceDays', 'lookbackDays']), path, errors);
      validatePortfolioCommon(raw, path, errors);
      if (!isIntInRange(raw.lookbackDays, 20, 252)) errors.push(`${path}.lookbackDays: 20~252 정수여야 합니다.`);
      return;
    }
    case 'faber_gtaa': {
      checkAllowedKeys(raw, new Set(['kind', 'assets', 'safeAsset', 'rebalanceDays', 'smaPeriod']), path, errors);
      validatePortfolioCommon(raw, path, errors);
      if (!isIntInRange(raw.smaPeriod, 20, 250)) errors.push(`${path}.smaPeriod: 20~250 정수여야 합니다.`);
      return;
    }
    case 'krx_sector_rs': {
      checkAllowedKeys(raw, new Set(['kind', 'assets', 'safeAsset', 'rebalanceDays', 'rsLookbackDays', 'topK', 'maxWeightPct']), path, errors);
      validatePortfolioCommon(raw, path, errors);
      if (!isIntInRange(raw.rsLookbackDays, 10, 120)) errors.push(`${path}.rsLookbackDays: 10~120 정수여야 합니다.`);
      if (!isIntInRange(raw.topK, 1, 5)) errors.push(`${path}.topK: 1~5 정수여야 합니다.`);
      if (!isIntInRange(raw.maxWeightPct, 20, 100)) errors.push(`${path}.maxWeightPct: 20~100 정수여야 합니다.`);
      return;
    }
    case 'clenow_momentum': {
      checkAllowedKeys(raw, new Set(['kind', 'assets', 'safeAsset', 'rebalanceDays', 'regressionDays', 'atrPeriod', 'regimeSmaPeriod', 'topK', 'riskPerAssetBps']), path, errors);
      validatePortfolioCommon(raw, path, errors);
      if (!isIntInRange(raw.regressionDays, 20, 252)) errors.push(`${path}.regressionDays: 20~252 정수여야 합니다.`);
      if (!isIntInRange(raw.atrPeriod, 10, 60)) errors.push(`${path}.atrPeriod: 10~60 정수여야 합니다.`);
      if (!isIntInRange(raw.regimeSmaPeriod, 20, 250)) errors.push(`${path}.regimeSmaPeriod: 20~250 정수여야 합니다.`);
      if (!isIntInRange(raw.topK, 1, 5)) errors.push(`${path}.topK: 1~5 정수여야 합니다.`);
      if (!isIntInRange(raw.riskPerAssetBps, 5, 100)) errors.push(`${path}.riskPerAssetBps: 5~100 정수여야 합니다.`);
      return;
    }
    case 'price_regime': {
      checkAllowedKeys(raw, new Set(['kind', 'assets', 'safeAsset', 'rebalanceDays', 'trendSmaPeriod', 'volLookback', 'maxAnnualVolPct', 'cautionExposurePct']), path, errors);
      validatePortfolioCommon(raw, path, errors);
      if (!isIntInRange(raw.trendSmaPeriod, 20, 250)) errors.push(`${path}.trendSmaPeriod: 20~250 정수여야 합니다.`);
      if (!isIntInRange(raw.volLookback, 10, 60)) errors.push(`${path}.volLookback: 10~60 정수여야 합니다.`);
      if (!isIntInRange(raw.maxAnnualVolPct, 5, 80)) errors.push(`${path}.maxAnnualVolPct: 5~80 정수여야 합니다.`);
      if (!isIntInRange(raw.cautionExposurePct, 0, 100)) errors.push(`${path}.cautionExposurePct: 0~100 정수여야 합니다.`);
      return;
    }
    default:
      errors.push(`${path}.kind: 지원하지 않는 신호 유형('${String(raw.kind)}')입니다.`);
  }
}

function validateSizing(raw: unknown, path: string, errors: string[]): void {
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    errors.push(`${path}: sizing 객체와 kind가 필요합니다.`);
    return;
  }
  switch (raw.kind) {
    case 'all_in':
      checkAllowedKeys(raw, new Set(['kind', 'maxAllocationPct']), path, errors);
      if (raw.maxAllocationPct !== undefined && !isFiniteNum(raw.maxAllocationPct, 5, 100)) {
        errors.push(`${path}.maxAllocationPct: 5~100 범위여야 합니다.`);
      }
      return;
    case 'fixed_fraction':
      checkAllowedKeys(raw, new Set(['kind', 'fraction']), path, errors);
      if (!isFiniteNum(raw.fraction, 0.05, 1)) errors.push(`${path}.fraction: 0.05~1 범위여야 합니다.`);
      return;
    case 'vol_target':
      checkAllowedKeys(raw, new Set(['kind', 'volLookback', 'targetAnnualVolPct', 'maxAllocationPct']), path, errors);
      if (!isIntInRange(raw.volLookback, 10, 60)) errors.push(`${path}.volLookback: 10~60 정수여야 합니다.`);
      if (!isFiniteNum(raw.targetAnnualVolPct, 5, 60)) errors.push(`${path}.targetAnnualVolPct: 5~60 범위여야 합니다.`);
      if (!isFiniteNum(raw.maxAllocationPct, 10, 100)) errors.push(`${path}.maxAllocationPct: 10~100 범위여야 합니다.`);
      return;
    case 'atr_risk':
      checkAllowedKeys(raw, new Set(['kind', 'atrPeriod', 'riskPerTradeBps', 'atrStopMultiple', 'maxAllocationPct']), path, errors);
      if (!isIntInRange(raw.atrPeriod, 5, 60)) errors.push(`${path}.atrPeriod: 5~60 정수여야 합니다.`);
      if (!isFiniteNum(raw.riskPerTradeBps, 10, 500)) errors.push(`${path}.riskPerTradeBps: 10~500 범위여야 합니다.`);
      if (!isFiniteNum(raw.atrStopMultiple, 0.5, 6)) errors.push(`${path}.atrStopMultiple: 0.5~6 범위여야 합니다.`);
      if (raw.maxAllocationPct !== undefined && !isFiniteNum(raw.maxAllocationPct, 10, 100)) {
        errors.push(`${path}.maxAllocationPct: 10~100 범위여야 합니다.`);
      }
      return;
    case 'fractional_kelly':
      checkAllowedKeys(raw, new Set(['kind', 'lambda', 'lookbackTrades', 'minFraction', 'maxFraction']), path, errors);
      if (!isFiniteNum(raw.lambda, 0.05, 0.5)) errors.push(`${path}.lambda: 0.05~0.5 범위여야 합니다.`);
      if (!isIntInRange(raw.lookbackTrades, 10, 500)) errors.push(`${path}.lookbackTrades: 10~500 정수여야 합니다.`);
      if (raw.minFraction !== undefined && !isFiniteNum(raw.minFraction, 0.01, 0.5)) {
        errors.push(`${path}.minFraction: 0.01~0.5 범위여야 합니다.`);
      }
      if (!isFiniteNum(raw.maxFraction, 0.05, 1)) errors.push(`${path}.maxFraction: 0.05~1 범위여야 합니다.`);
      if (typeof raw.minFraction === 'number' && typeof raw.maxFraction === 'number' && raw.minFraction > raw.maxFraction) {
        errors.push(`${path}: minFraction은 maxFraction 이하이어야 합니다.`);
      }
      return;
    default:
      errors.push(`${path}.kind: 지원하지 않는 사이징 유형('${String(raw.kind)}')입니다.`);
  }
}

function validateGuardrailParams(
  kind: GuardrailKind,
  params: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  switch (kind) {
    case 'stop_pct':
      checkAllowedKeys(params, new Set(['pct']), path, errors);
      if (!isFiniteNum(params.pct, 0.5, 35)) errors.push(`${path}.pct: 0.5~35 범위여야 합니다.`);
      return;
    case 'stop_atr':
      checkAllowedKeys(params, new Set(['atrPeriod', 'atrMult']), path, errors);
      if (!isIntInRange(params.atrPeriod, 5, 60)) errors.push(`${path}.atrPeriod: 5~60 정수여야 합니다.`);
      if (!isFiniteNum(params.atrMult, 0.5, 8)) errors.push(`${path}.atrMult: 0.5~8 범위여야 합니다.`);
      return;
    case 'trailing_chandelier':
      checkAllowedKeys(params, new Set(['atrPeriod', 'atrMultiplier']), path, errors);
      if (!isIntInRange(params.atrPeriod, 5, 60)) errors.push(`${path}.atrPeriod: 5~60 정수여야 합니다.`);
      if (!isFiniteNum(params.atrMultiplier, 1, 8)) errors.push(`${path}.atrMultiplier: 1~8 범위여야 합니다.`);
      return;
    case 'time_stop':
      checkAllowedKeys(params, new Set(['maxBars']), path, errors);
      if (!isIntInRange(params.maxBars, 1, 252)) errors.push(`${path}.maxBars: 1~252 정수여야 합니다.`);
      return;
    case 'portfolio_daily_loss':
      checkAllowedKeys(params, new Set(['maxDailyLossPct', 'flattenOnTrigger']), path, errors);
      if (!isFiniteNum(params.maxDailyLossPct, 0.5, 25)) errors.push(`${path}.maxDailyLossPct: 0.5~25 범위여야 합니다.`);
      if (params.flattenOnTrigger !== undefined && typeof params.flattenOnTrigger !== 'boolean') {
        errors.push(`${path}.flattenOnTrigger: boolean이어야 합니다.`);
      }
      return;
    case 'drawdown_throttle':
      checkAllowedKeys(params, new Set(['ddThresholdPct', 'scaleFactor']), path, errors);
      if (!isFiniteNum(params.ddThresholdPct, 2, 50)) errors.push(`${path}.ddThresholdPct: 2~50 범위여야 합니다.`);
      if (!isFiniteNum(params.scaleFactor, 0.1, 0.95)) errors.push(`${path}.scaleFactor: 0.1~0.95 범위여야 합니다.`);
      return;
    case 'max_concurrent':
      checkAllowedKeys(params, new Set(['maxPositions']), path, errors);
      if (!isIntInRange(params.maxPositions, 1, 20)) errors.push(`${path}.maxPositions: 1~20 정수여야 합니다.`);
      return;
    case 'max_weight':
      checkAllowedKeys(params, new Set(['maxWeightPct']), path, errors);
      if (!isFiniteNum(params.maxWeightPct, 5, 100)) errors.push(`${path}.maxWeightPct: 5~100 범위여야 합니다.`);
      return;
    case 'vol_target':
      checkAllowedKeys(params, new Set(['volLookback', 'targetAnnualVolPct', 'maxScale']), path, errors);
      if (!isIntInRange(params.volLookback, 5, 60)) errors.push(`${path}.volLookback: 5~60 정수여야 합니다.`);
      if (!isFiniteNum(params.targetAnnualVolPct, 5, 60)) errors.push(`${path}.targetAnnualVolPct: 5~60 범위여야 합니다.`);
      if (params.maxScale !== undefined && !isFiniteNum(params.maxScale, 0.1, 1.5)) {
        errors.push(`${path}.maxScale: 0.1~1.5 범위여야 합니다.`);
      }
      return;
    case 'regime_block':
      checkAllowedKeys(params, new Set(['trendMaPeriod', 'volLookback', 'maxAnnualVolPct']), path, errors);
      if (!isIntInRange(params.trendMaPeriod, 20, 250)) errors.push(`${path}.trendMaPeriod: 20~250 정수여야 합니다.`);
      if (!isIntInRange(params.volLookback, 10, 60)) errors.push(`${path}.volLookback: 10~60 정수여야 합니다.`);
      if (!isFiniteNum(params.maxAnnualVolPct, 10, 100)) errors.push(`${path}.maxAnnualVolPct: 10~100 범위여야 합니다.`);
      return;
    case 'liquidity_cap':
      checkAllowedKeys(params, new Set(['advLookback', 'maxParticipationPct']), path, errors);
      if (!isIntInRange(params.advLookback, 5, 60)) errors.push(`${path}.advLookback: 5~60 정수여야 합니다.`);
      if (!isFiniteNum(params.maxParticipationPct, 0.1, 25)) errors.push(`${path}.maxParticipationPct: 0.1~25 범위여야 합니다.`);
      return;
    case 'gap_block':
      checkAllowedKeys(params, new Set(['maxGapPct']), path, errors);
      if (!isFiniteNum(params.maxGapPct, 1, 25)) errors.push(`${path}.maxGapPct: 1~25 범위여야 합니다.`);
      return;
    case 'limit_proximity_block':
      checkAllowedKeys(params, new Set(['bufferPct']), path, errors);
      if (!isFiniteNum(params.bufferPct, 1, 20)) errors.push(`${path}.bufferPct: 1~20 범위여야 합니다.`);
      return;
    case 'loss_streak_cooldown':
      checkAllowedKeys(params, new Set(['maxConsecutiveLosses', 'cooldownBars']), path, errors);
      if (!isIntInRange(params.maxConsecutiveLosses, 1, 10)) errors.push(`${path}.maxConsecutiveLosses: 1~10 정수여야 합니다.`);
      if (!isIntInRange(params.cooldownBars, 1, 60)) errors.push(`${path}.cooldownBars: 1~60 정수여야 합니다.`);
      return;
    case 'max_trades_per_day':
      checkAllowedKeys(params, new Set(['maxTrades']), path, errors);
      if (!isIntInRange(params.maxTrades, 1, 20)) errors.push(`${path}.maxTrades: 1~20 정수여야 합니다.`);
      return;
  }
}

function validateRisk(raw: unknown, path: string, errors: string[]): void {
  if (!isRecord(raw)) {
    errors.push(`${path}: risk 객체가 필요합니다.`);
    return;
  }
  checkAllowedKeys(raw, new Set(['unconstrained', 'rules']), path, errors);
  if (typeof raw.unconstrained !== 'boolean') {
    errors.push(`${path}.unconstrained: boolean이어야 합니다.`);
  }
  if (!Array.isArray(raw.rules)) {
    errors.push(`${path}.rules: 배열이어야 합니다.`);
    return;
  }
  if (raw.rules.length > MAX_GUARDRAIL_RULES) {
    errors.push(`${path}.rules: 가드레일 규칙은 최대 ${MAX_GUARDRAIL_RULES}개까지 허용됩니다.`);
  }
  for (let i = 0; i < raw.rules.length; i++) {
    const r = raw.rules[i];
    const rPath = `${path}.rules[${i}]`;
    if (!isRecord(r)) {
      errors.push(`${rPath}: 객체여야 합니다.`);
      continue;
    }
    checkAllowedKeys(r, new Set(['kind', 'params', 'provenance']), rPath, errors);
    if (typeof r.kind !== 'string' || !GUARDRAIL_SET.has(r.kind)) {
      errors.push(`${rPath}.kind: 지원하지 않는 가드레일 유형('${String(r.kind)}')입니다.`);
    } else if (!isRecord(r.params)) {
      errors.push(`${rPath}.params: 객체여야 합니다.`);
    } else {
      validateGuardrailParams(r.kind as GuardrailKind, r.params, `${rPath}.params`, errors);
    }
    if (!isRecord(r.provenance)) {
      errors.push(`${rPath}.provenance: 객체여야 합니다.`);
    } else {
      checkAllowedKeys(r.provenance, new Set(['origin', 'failureClusterId', 'evidence']), `${rPath}.provenance`, errors);
      if (typeof r.provenance.origin !== 'string' || !GUARDRAIL_ORIGINS.has(r.provenance.origin)) {
        errors.push(`${rPath}.provenance.origin: 올바른 출처 값이 아닙니다.`);
      }
      if (
        r.provenance.failureClusterId !== undefined &&
        (typeof r.provenance.failureClusterId !== 'string' || !FAILURE_CLUSTERS.has(r.provenance.failureClusterId))
      ) {
        errors.push(`${rPath}.provenance.failureClusterId: 올바른 실패 군집 ID가 아닙니다.`);
      }
      if (r.provenance.evidence !== undefined) {
        const ev = r.provenance.evidence;
        if (!isRecord(ev)) {
          errors.push(`${rPath}.provenance.evidence: 객체여야 합니다.`);
        } else {
          checkAllowedKeys(
            ev,
            new Set(['metric', 'deltaMean', 'ciLow', 'ciHigh', 'folds', 'bootstrapB', 'datasetSha', 'split']),
            `${rPath}.provenance.evidence`,
            errors,
          );
          if (!['cvar95', 'maxDrawdown', 'calmar', 'dsr', 'netReturn'].includes(String(ev.metric))) {
            errors.push(`${rPath}.provenance.evidence.metric: 허용되지 않은 지표입니다.`);
          }
          for (const k of ['deltaMean', 'ciLow', 'ciHigh']) {
            if (typeof ev[k] !== 'number' || !Number.isFinite(ev[k])) {
              errors.push(`${rPath}.provenance.evidence.${k}: 유한 숫자여야 합니다.`);
            }
          }
          if (!isIntInRange(ev.folds, 1, 100)) errors.push(`${rPath}.provenance.evidence.folds: 1~100 정수여야 합니다.`);
          if (!isIntInRange(ev.bootstrapB, 10, 50_000)) errors.push(`${rPath}.provenance.evidence.bootstrapB: 10~50000 정수여야 합니다.`);
          if (typeof ev.datasetSha !== 'string' || ev.datasetSha.length === 0) {
            errors.push(`${rPath}.provenance.evidence.datasetSha: 비어 있지 않은 문자열이어야 합니다.`);
          }
          if (ev.split !== undefined && ev.split !== 'selection_oos' && ev.split !== 'holdout_eval') {
            errors.push(`${rPath}.provenance.evidence.split: 'selection_oos' 또는 'holdout_eval'이어야 합니다.`);
          }
        }
      }
    }
  }
}

/**
 * 임의의 입력을 StrategyGenomeV1 규격으로 엄격 검증한다.
 * 비허용 필드(executionApproval, costOverride, scoreWeights, live 등), 순환 참조,
 * 앙상블 깊이·구성원 수·가중치 합, 가드레일 상한(8개), 유계 파라미터를 전수 확인한다.
 */
export function validateStrategyGenome(raw: unknown): GenomeValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ['genome: 최상위 객체가 필요합니다.'] };
  }

  scanForbiddenAndCycles(raw, 'genome', new WeakSet<object>(), errors);
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  checkAllowedKeys(
    raw,
    new Set([
      'schemaVersion',
      'id',
      'parentId',
      'family',
      'signal',
      'universe',
      'execution',
      'sizing',
      'risk',
      'parents',
      'provenance',
    ]),
    'genome',
    errors,
  );

  if (raw.schemaVersion !== 'strategy-genome/1') {
    errors.push("genome.schemaVersion: 'strategy-genome/1'이어야 합니다.");
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 128) {
    errors.push('genome.id: 1~128자 문자열이어야 합니다.');
  }
  if (raw.parentId !== null && (typeof raw.parentId !== 'string' || raw.parentId.length === 0)) {
    errors.push('genome.parentId: null 또는 비어 있지 않은 문자열이어야 합니다.');
  }

  const validFamilies: ReadonlySet<string> = new Set<StrategyFamily>([
    'single_rule',
    'portfolio_allocation',
    'p1_alpha',
    'ensemble',
  ]);
  if (typeof raw.family !== 'string' || !validFamilies.has(raw.family)) {
    errors.push('genome.family: 허용된 전략 패밀리가 아닙니다.');
  }

  validateSignal(raw.signal, 'genome.signal', 0, errors);

  // family와 signal.kind 정합성 확인
  if (isRecord(raw.signal) && typeof raw.signal.kind === 'string' && typeof raw.family === 'string') {
    const kind = raw.signal.kind;
    if (raw.family === 'single_rule' && !LEGACY_SINGLE_KINDS.has(kind)) {
      errors.push(`genome.family: single_rule은 레거시 단일 규칙과만 짝지을 수 있습니다(${kind}).`);
    } else if (raw.family === 'portfolio_allocation' && !LEGACY_PORTFOLIO_KINDS.has(kind)) {
      errors.push(`genome.family: portfolio_allocation은 다종목 규칙과만 짝지을 수 있습니다(${kind}).`);
    } else if (raw.family === 'p1_alpha' && (!P1_KINDS.has(kind) || kind === 'ensemble')) {
      errors.push(`genome.family: p1_alpha는 ts_momentum·zscore_reversion·ibs_reversion과만 짝지을 수 있습니다(${kind}).`);
    } else if (raw.family === 'ensemble' && kind !== 'ensemble') {
      errors.push(`genome.family: ensemble은 ensemble 신호와만 짝지을 수 있습니다(${kind}).`);
    }
  }

  // universe 검증
  if (!isRecord(raw.universe)) {
    errors.push('genome.universe: 객체여야 합니다.');
  } else {
    checkAllowedKeys(raw.universe, new Set(['codes', 'safeAsset', 'maxAssets']), 'genome.universe', errors);
    const codes = validateCodeList(raw.universe.codes, 1, 20, 'genome.universe.codes', errors);
    if (raw.universe.safeAsset !== undefined && raw.universe.safeAsset !== null) {
      if (typeof raw.universe.safeAsset !== 'string' || !CODE_REGEX.test(raw.universe.safeAsset)) {
        errors.push('genome.universe.safeAsset: 6자리 종목 코드 또는 null이어야 합니다.');
      } else if (codes.includes(raw.universe.safeAsset)) {
        errors.push('genome.universe.safeAsset: codes 목록과 중복될 수 없습니다.');
      }
    }
    if (raw.universe.maxAssets !== undefined && !isIntInRange(raw.universe.maxAssets, 1, 20)) {
      errors.push('genome.universe.maxAssets: 1~20 정수여야 합니다.');
    }
  }

  // execution 검증
  if (!isRecord(raw.execution)) {
    errors.push('genome.execution: 객체여야 합니다.');
  } else {
    checkAllowedKeys(raw.execution, new Set(['timing', 'rebalanceDays']), 'genome.execution', errors);
    if (!['next_open', 'intraday_breakout', 'next_close'].includes(String(raw.execution.timing))) {
      errors.push("genome.execution.timing: 'next_open' | 'intraday_breakout' | 'next_close' 중 하나여야 합니다.");
    }
    if (isRecord(raw.signal) && typeof raw.signal.kind === 'string' && typeof raw.execution.timing === 'string') {
      if (raw.signal.kind === 'volatility_breakout' && raw.execution.timing !== 'intraday_breakout') {
        errors.push(
          `genome.execution.timing: volatility_breakout 신호는 'intraday_breakout' 실행 타이밍 전용입니다(현재 '${raw.execution.timing}').`,
        );
      } else if (raw.signal.kind !== 'volatility_breakout' && raw.execution.timing === 'intraday_breakout') {
        errors.push(
          `genome.execution.timing: 'intraday_breakout' 실행 타이밍은 volatility_breakout 신호 전용입니다(현재 '${raw.signal.kind}').`,
        );
      }
    }
    if (raw.execution.rebalanceDays !== undefined && !isIntInRange(raw.execution.rebalanceDays, 1, 120)) {
      errors.push('genome.execution.rebalanceDays: 1~120 정수여야 합니다.');
    }
  }

  validateSizing(raw.sizing, 'genome.sizing', errors);
  validateRisk(raw.risk, 'genome.risk', errors);

  if (!Array.isArray(raw.parents) || !raw.parents.every((p) => typeof p === 'string' && p.length > 0)) {
    errors.push('genome.parents: 비어 있지 않은 문자열 배열이어야 합니다.');
  }

  if (!isRecord(raw.provenance)) {
    errors.push('genome.provenance: 객체여야 합니다.');
  } else {
    checkAllowedKeys(raw.provenance, new Set(['origin', 'createdAt', 'notes', 'tags']), 'genome.provenance', errors);
    if (typeof raw.provenance.origin !== 'string' || raw.provenance.origin.length === 0) {
      errors.push('genome.provenance.origin: 비어 있지 않은 문자열이어야 합니다.');
    }
    if (raw.provenance.createdAt !== undefined && typeof raw.provenance.createdAt !== 'string') {
      errors.push('genome.provenance.createdAt: 문자열이어야 합니다.');
    }
    if (raw.provenance.notes !== undefined && typeof raw.provenance.notes !== 'string') {
      errors.push('genome.provenance.notes: 문자열이어야 합니다.');
    }
    if (raw.provenance.tags !== undefined && (!Array.isArray(raw.provenance.tags) || !raw.provenance.tags.every((t) => typeof t === 'string'))) {
      errors.push('genome.provenance.tags: 문자열 배열이어야 합니다.');
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // 내용 주소 해시(id === computeGenomeId(canonical)) 엄격 일치 검증
  const typed = raw as unknown as StrategyGenomeV1;
  const expectedId = computeGenomeId(typed);
  if (typed.id !== expectedId) {
    return {
      ok: false,
      errors: [`genome.id: 내용 주소 해시 불일치(expected=${expectedId}, actual=${typed.id}).`],
    };
  }

  return { ok: true, genome: typed };
}

/**
 * 값을 재귀적으로 키 정렬·정규화하여 결정론 JSON 직렬화에 적합한 구조로 변환한다.
 */
function canonicalizeValue(value: unknown): unknown {
  if (typeof value === 'number') {
    return Object.is(value, -0) ? 0 : value;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    const v = obj[key];
    if (v === undefined) continue;
    out[key] = canonicalizeValue(v);
  }
  return out;
}

/**
 * 전략 게놈(또는 임의 구조 객체)을 재귀적 키 정렬로 결정론 JSON 문자열로 직렬화한다.
 */
export function canonicalizeGenome(genome: unknown): string {
  return JSON.stringify(canonicalizeValue(genome));
}

/**
 * 게놈 본문(id 필드 제외)의 정규화 문자열에 대해 SHA-256 내용 주소(64자 hex)를 산출한다.
 * 동일한 전략·사이징·리스크·유니버스 구성은 항상 동일한 ID를 생성하며, id 할당 후 재계산해도 멱등하다.
 */
export function computeGenomeId(genome: Omit<StrategyGenomeV1, 'id'> & { id?: string }): string {
  const { id: _ignored, ...content } = genome;
  const canonical = canonicalizeGenome(content);
  return createHash('sha256').update(canonical).digest('hex');
}

/** 레거시 전략 규칙 입력 형태. */
export interface FromLegacyStrategyInput {
  code: string;
  rule: LegacySingleSignalSpec | LegacyPortfolioSignalSpec;
  overlay?: LegacyExitOverlay;
  origin?: string;
  notes?: string;
}

/**
 * 기존 shared/strategy-rules.ts(11종 + 오버레이 2종) 및 shared/portfolio-rules.ts(5종)를
 * StrategyGenomeV1으로 무손실 변환한다.
 */
export function fromLegacyStrategy(input: FromLegacyStrategyInput): StrategyGenomeV1 {
  const isPortfolio = LEGACY_PORTFOLIO_KINDS.has(input.rule.kind);
  const family: StrategyFamily = isPortfolio ? 'portfolio_allocation' : 'single_rule';

  const universe: UniverseSpec = isPortfolio
    ? {
        codes: [...(input.rule as LegacyPortfolioSignalSpec).assets],
        safeAsset: (input.rule as LegacyPortfolioSignalSpec).safeAsset,
      }
    : {
        codes: [input.code],
      };

  const execution: ExecutionSpec = isPortfolio
    ? {
        timing: 'next_open',
        rebalanceDays: (input.rule as LegacyPortfolioSignalSpec).rebalanceDays,
      }
    : {
        timing: input.rule.kind === 'volatility_breakout' ? 'intraday_breakout' : 'next_open',
      };

  const sizing: SizingSpec =
    !isPortfolio && input.overlay?.volatilityParity
      ? {
          kind: 'vol_target',
          volLookback: input.overlay.volatilityParity.volLookback,
          targetAnnualVolPct: input.overlay.volatilityParity.targetAnnualVolPct,
          maxAllocationPct: input.overlay.volatilityParity.maxAllocationPct,
        }
      : { kind: 'all_in' };

  const rules: AdaptiveGuardrailRule[] = [];
  if (!isPortfolio && input.overlay?.chandelier) {
    rules.push({
      kind: 'trailing_chandelier',
      params: {
        atrPeriod: input.overlay.chandelier.atrPeriod,
        atrMultiplier: input.overlay.chandelier.atrMultiplier,
      },
      provenance: { origin: 'legacy_overlay' },
    });
  }

  const risk: RiskPolicyGenome = {
    unconstrained: rules.length === 0,
    rules,
  };

  const draft: Omit<StrategyGenomeV1, 'id'> = {
    schemaVersion: 'strategy-genome/1',
    parentId: null,
    family,
    signal: structuredClone(input.rule) as SignalSpec,
    universe,
    execution,
    sizing,
    risk,
    parents: [],
    provenance: {
      origin: input.origin ?? 'legacy_adapter',
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    },
  };

  return {
    ...draft,
    id: computeGenomeId(draft),
  };
}

/**
 * StrategyGenomeV1을 기존 레거시 전략 규칙/오버레이 호환 DTO로 무손실 역변환한다.
 * P1 신규 신호, 앙상블, 다중 가드레일, 비호환 사이징, maxAllocationPct < 100,
 * 비표준 execution.timing, safeAsset/maxAssets 제약 등 의미 손실이 생기는 투영은
 * 모두 { compatible: false, reason: 'research_only' }를 반환한다.
 */
export function toLegacyProjection(genome: StrategyGenomeV1): LegacyProjectionResult {
  const validation = validateStrategyGenome(genome);
  if (!validation.ok) {
    return { compatible: false, reason: 'research_only', details: validation.errors };
  }

  const details: string[] = [];

  if (LEGACY_PORTFOLIO_KINDS.has(genome.signal.kind)) {
    const rule = genome.signal as LegacyPortfolioSignalSpec;
    if (genome.sizing.kind !== 'all_in') {
      details.push(`다종목 레거시 전략은 ${genome.sizing.kind} 사이징을 지원하지 않습니다.`);
    } else if (genome.sizing.maxAllocationPct !== undefined && genome.sizing.maxAllocationPct < 100) {
      details.push(`다종목 레거시 전략은 maxAllocationPct(${genome.sizing.maxAllocationPct}%) 축소를 지원하지 않습니다.`);
    }
    if (!genome.risk.unconstrained && genome.risk.rules.length > 0) {
      details.push('다종목 레거시 전략은 추가 가드레일 오버레이를 지원하지 않습니다.');
    }
    if (genome.execution.timing !== 'next_open') {
      details.push(`다종목 레거시 전략은 execution.timing='${genome.execution.timing}'을 지원하지 않습니다(next_open 전용).`);
    }
    if (genome.execution.rebalanceDays !== undefined && genome.execution.rebalanceDays !== rule.rebalanceDays) {
      details.push(
        `execution.rebalanceDays(${genome.execution.rebalanceDays})가 신호 rebalanceDays(${rule.rebalanceDays})와 달라 무손실 투영이 불가합니다.`,
      );
    }
    if (genome.universe.safeAsset !== undefined && genome.universe.safeAsset !== rule.safeAsset) {
      details.push('universe.safeAsset이 포트폴리오 규칙의 safeAsset과 달라 무손실 투영이 불가합니다.');
    }
    if (genome.universe.maxAssets !== undefined && genome.universe.maxAssets < rule.assets.length) {
      details.push(`universe.maxAssets(${genome.universe.maxAssets}) 제약은 레거시 포트폴리오 엔진으로 무손실 투영할 수 없습니다.`);
    }
    if (
      genome.universe.codes.length !== rule.assets.length ||
      genome.universe.codes.some((c, idx) => c !== rule.assets[idx])
    ) {
      details.push('universe.codes와 포트폴리오 신호 assets 목록이 일치하지 않습니다.');
    }
    if (details.length > 0) {
      return { compatible: false, reason: 'research_only', details };
    }
    const clonedRule = structuredClone(rule);
    return {
      compatible: true,
      kind: 'portfolio',
      code: clonedRule.assets[0],
      rule: clonedRule,
    };
  }

  if (!LEGACY_SINGLE_KINDS.has(genome.signal.kind)) {
    details.push(`신규 연구 전용 신호(${genome.signal.kind})는 레거시 실행기로 투영할 수 없습니다.`);
  }
  if (genome.universe.codes.length !== 1) {
    details.push(`레거시 단일 전략은 정확히 1개 종목만 허용합니다(현재 ${genome.universe.codes.length}개).`);
  }
  if (genome.universe.safeAsset !== undefined && genome.universe.safeAsset !== null) {
    details.push('레거시 단일 전략은 universe.safeAsset 대피 자산을 지원하지 않습니다.');
  }
  if (genome.universe.maxAssets !== undefined && genome.universe.maxAssets !== 1) {
    details.push(`레거시 단일 전략은 universe.maxAssets(${genome.universe.maxAssets}) 설정을 지원하지 않습니다.`);
  }
  const expectedTiming =
    genome.signal.kind === 'volatility_breakout' ? 'intraday_breakout' : 'next_open';
  if (genome.execution.timing !== expectedTiming) {
    details.push(
      `레거시 ${genome.signal.kind} 실행 타이밍은 '${expectedTiming}'만 무손실 호환됩니다(현재 '${genome.execution.timing}').`,
    );
  }
  if (genome.execution.rebalanceDays !== undefined) {
    details.push('레거시 단일 전략은 execution.rebalanceDays 주기를 지원하지 않습니다.');
  }

  const overlay: LegacyExitOverlay = {};
  if (genome.sizing.kind === 'vol_target') {
    overlay.volatilityParity = {
      volLookback: genome.sizing.volLookback,
      targetAnnualVolPct: genome.sizing.targetAnnualVolPct,
      maxAllocationPct: genome.sizing.maxAllocationPct,
    };
  } else if (genome.sizing.kind === 'all_in') {
    if (genome.sizing.maxAllocationPct !== undefined && genome.sizing.maxAllocationPct < 100) {
      details.push(
        `all_in.maxAllocationPct(${genome.sizing.maxAllocationPct}%) < 100은 레거시 실행기에서 손실되므로 research_only입니다.`,
      );
    }
  } else {
    details.push(`사이징(${genome.sizing.kind})은 레거시 오버레이로 표현할 수 없습니다.`);
  }

  if (!genome.risk.unconstrained && genome.risk.rules.length > 0) {
    if (
      genome.risk.rules.length === 1 &&
      genome.risk.rules[0].kind === 'trailing_chandelier'
    ) {
      const p = genome.risk.rules[0].params;
      overlay.chandelier = {
        atrPeriod: Number(p.atrPeriod),
        atrMultiplier: Number(p.atrMultiplier),
      };
    } else {
      details.push(
        `복합·적응형 가드레일(${genome.risk.rules.map((r) => r.kind).join(', ')})은 레거시 실행기와 호환되지 않습니다.`,
      );
    }
  }

  if (details.length > 0) {
    return { compatible: false, reason: 'research_only', details };
  }

  const hasOverlay = overlay.chandelier !== undefined || overlay.volatilityParity !== undefined;
  return {
    compatible: true,
    kind: 'single',
    code: genome.universe.codes[0],
    rule: structuredClone(genome.signal) as LegacySingleSignalSpec,
    ...(hasOverlay ? { overlay } : {}),
  };
}

/**
 * 앙상블 게놈 구성 헬퍼: 구성원 배열과 가중치를 정규화해 유효한 StrategyGenomeV1을 생성한다.
 */
export function buildEnsembleGenome(params: {
  codes: string[];
  members: EnsembleMemberSpec[];
  threshold: number;
  risk?: RiskPolicyGenome;
  sizing?: SizingSpec;
  origin?: string;
}): StrategyGenomeV1 {
  const draft: Omit<StrategyGenomeV1, 'id'> = {
    schemaVersion: 'strategy-genome/1',
    parentId: null,
    family: 'ensemble',
    signal: {
      kind: 'ensemble',
      members: params.members,
      threshold: params.threshold,
    },
    universe: { codes: [...params.codes] },
    execution: { timing: 'next_open' },
    sizing: params.sizing ?? { kind: 'all_in' },
    risk: params.risk ?? { unconstrained: true, rules: [] },
    parents: [],
    provenance: { origin: params.origin ?? 'research_builder' },
  };
  return { ...draft, id: computeGenomeId(draft) };
}
