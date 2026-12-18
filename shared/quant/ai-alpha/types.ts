/**
 * AI Alpha Engine v1 (`AiAlphaModelArtifactV1`) 스키마 계약 및 순수 런타임 검증기.
 *
 * - 외부 npm 의존성 0개 · Node 내장 모듈 0개 · Node 24 네이티브 erasable TS 완전 호환.
 * - 기기 시계(`Date.now`, `new Date`) 호출 0건: 날짜 검증은 순수 정수 달력 산술로 수행한다.
 * - `ml/alpha-factory/src/alpha_factory/export/artifact_v1.py` 및 실제 산출물 JSON과 1:1 일치한다.
 */

export const AI_ALPHA_SCHEMA_VERSION = 'ai-alpha-v1' as const;
export const AI_ALPHA_GOLDEN_SCHEMA_VERSION = 'ai-alpha-golden-v1' as const;
export const AI_ALPHA_TRACKS = ['krx_stock_s', 'krx_etf_e'] as const;
/** 소유자 확정(`item:783`, 2026-12-18) 승격·Holdout 적격 트랙. */
export const AI_ALPHA_PROMOTION_ELIGIBLE_TRACKS = ['krx_stock_s'] as const;
/** 소유자 확정(`item:783`, 2026-12-18) 공식 보류 트랙(승격·Holdout 대상 제외). */
export const AI_ALPHA_SUSPENDED_TRACKS = ['krx_etf_e'] as const;
export const AI_ALPHA_HORIZONS = [5, 10, 20] as const;
/** 소유자 확정 Gate 1A 일별 ICIR 하한(연율화 약 4.76+; 기존 연율 오적용 0.45 정정). */
export const AI_ALPHA_GATE1A_MIN_ICIR_DAILY = 0.30;
/** 소유자 확정 Gate 1C 생존편향 보정 모멘텀 기준선 PIT ADV20 하한(50억 원). */
export const AI_ALPHA_GATE1C_PIT_ADV20_MIN_WON = 5_000_000_000;
/** Python ↔ Node 24 패리티용 `meta_sizer` 동적 노출도 산출 모드. */
export const AI_ALPHA_META_SIZING_MODES = ['legacy_kelly', 'calibrated_vol_target'] as const;
export type AiAlphaMetaSizingMode = (typeof AI_ALPHA_META_SIZING_MODES)[number];

export const SYMBOLIC_UNARY_POINTWISE_OPS = [
  'neg',
  'abs',
  'sign',
  'log1p_abs',
  'sqrt_abs',
  'clip_z',
  'signed_power',
  'square',
] as const;

export const SYMBOLIC_UNARY_CS_OPS = ['cs_rank', 'cs_zscore', 'cs_demean'] as const;

export const SYMBOLIC_UNARY_TS_OPS = [
  'ts_delta_1',
  'ts_delta_5',
  'ts_delta_20',
  'ts_mean_5',
  'ts_mean_20',
  'ts_std_5',
  'ts_std_20',
  'ts_rank_10',
  'ts_rank_20',
  'ts_min_10',
  'ts_max_10',
  'ts_skew_20',
  'ts_zscore_20',
  'decay_linear_5',
  'decay_linear_10',
] as const;

export const SYMBOLIC_BINARY_POINTWISE_OPS = [
  'add',
  'sub',
  'mul',
  'div_safe',
  'max2',
  'min2',
] as const;

export const SYMBOLIC_BINARY_TS_OPS = ['ts_corr_20'] as const;

export const DEFAULT_MAX_SYMBOLIC_DEPTH = 16;

export type AiAlphaSchemaVersion = typeof AI_ALPHA_SCHEMA_VERSION;
export type AiAlphaTrack = (typeof AI_ALPHA_TRACKS)[number];
export type AiAlphaHorizonDays = (typeof AI_ALPHA_HORIZONS)[number];

export type SymbolicUnaryPointwiseOp = (typeof SYMBOLIC_UNARY_POINTWISE_OPS)[number];
export type SymbolicUnaryCsOp = (typeof SYMBOLIC_UNARY_CS_OPS)[number];
export type SymbolicUnaryTsOp = (typeof SYMBOLIC_UNARY_TS_OPS)[number];
export type SymbolicBinaryPointwiseOp = (typeof SYMBOLIC_BINARY_POINTWISE_OPS)[number];
export type SymbolicBinaryTsOp = (typeof SYMBOLIC_BINARY_TS_OPS)[number];

export type SymbolicUnaryOp =
  | SymbolicUnaryPointwiseOp
  | SymbolicUnaryCsOp
  | SymbolicUnaryTsOp;
export type SymbolicBinaryOp = SymbolicBinaryPointwiseOp | SymbolicBinaryTsOp;
export type SymbolicOperator = SymbolicUnaryOp | SymbolicBinaryOp;

/** 심볼릭 알파 AST 단말 노드 (`feature`). */
export interface SymbolicFeatureNode {
  readonly op: 'feature';
  readonly name: string;
}

/** 심볼릭 알파 AST 연산 노드 (단항/이항). */
export interface SymbolicOpNode {
  readonly op: SymbolicOperator;
  readonly args: readonly SymbolicAstNode[];
}

/** 심볼릭 알파 AST 노드 유니온. */
export type SymbolicAstNode = SymbolicFeatureNode | SymbolicOpNode;

/** 3대 선발 조건을 통과해 아티팩트에 수록된 심볼릭 알파 항목. */
export interface SelectedSymbolicAlphaV1 {
  readonly id: string;
  readonly ast: SymbolicAstNode;
  readonly weight: number;
  readonly oosRankIc: number;
  readonly oosIcir: number;
  readonly depth: number;
  readonly size: number;
}

/** LightGBM `CompactDecisionTree` (`kind === 'standard'`). */
export interface StandardDecisionTreeV1 {
  readonly kind: 'standard';
  readonly featureIdx: readonly number[];
  readonly threshold: readonly number[];
  readonly leftChild: readonly number[];
  readonly rightChild: readonly number[];
  readonly defaultLeft: readonly boolean[];
  readonly missingType: readonly string[];
  readonly leafValue: readonly number[];
}

/** CatBoost 대칭 트리 분할 조건. */
export interface ObliviousSplitV1 {
  readonly featureIdx: number;
  readonly threshold: number;
  readonly nanMode?: string;
}

/** CatBoost 대칭 트리 (`kind === 'oblivious'`). */
export interface ObliviousDecisionTreeV1 {
  readonly kind: 'oblivious';
  readonly depth: number;
  readonly splits: readonly ObliviousSplitV1[];
  readonly leafValues: readonly number[];
}

export type GbdtTreeV1 = StandardDecisionTreeV1 | ObliviousDecisionTreeV1;

/** GBDT 모델 번들 (`lightgbm` 또는 `catboost`). */
export interface GbdtBundleV1 {
  readonly name: string;
  readonly kind: 'standard' | 'oblivious';
  readonly weight: number;
  readonly scale: number;
  readonly bias: number;
  readonly trees: readonly GbdtTreeV1[];
}

/** Ridge / Huber 선형 모델 스펙. */
export interface LinearModelV1 {
  readonly modelType: 'ridge' | 'huber';
  readonly intercept: number;
  readonly weights: Readonly<Record<string, number>>;
  readonly imputationMedians: Readonly<Record<string, number>>;
  readonly scaleMeans: Readonly<Record<string, number>>;
  readonly scaleStds: Readonly<Record<string, number>>;
}

/** 앙상블 결합 컴포넌트 항목 (`fixed_zscore`). */
export interface EnsembleComponentPolicyV1 {
  readonly name: string;
  readonly weight: number;
  readonly mean: number;
  readonly std: number;
}

/** 앙상블 결합 정책. */
export interface EnsemblePolicyV1 {
  readonly scaling: 'fixed_zscore';
  readonly components: readonly EnsembleComponentPolicyV1[];
}

/** 대각 공분산 가우시안 혼합 모델(GMM) 레짐 분류기. */
export interface GmmDiagRegimeModelV1 {
  readonly kind: 'gmm_diag';
  readonly nComponents: number;
  readonly featureNames: readonly string[];
  readonly imputationMedians: readonly number[];
  readonly scaleMeans: readonly number[];
  readonly scaleStds: readonly number[];
  readonly weights: readonly number[];
  readonly means: readonly (readonly number[])[];
  readonly covariances: readonly (readonly number[])[];
}

/** 로지스틱 회귀 메타 라벨러 분류기. */
export interface LogisticMetaClassifierV1 {
  readonly kind: 'logistic_regression';
  readonly featureNames: readonly string[];
  readonly imputationMedians: readonly number[];
  readonly scaleMeans: readonly number[];
  readonly scaleStds: readonly number[];
  readonly intercept: number;
  readonly weights: readonly number[];
}

/** 메타 라벨러 및 레짐/사이징 스펙. */
export interface MetaLabelerV1 {
  readonly regimeWeights: readonly number[];
  readonly thresholdProb: number;
  readonly targetAnnualVol: number;
  readonly drawdownThrottleMaxDd: number;
  readonly sizingMode?: AiAlphaMetaSizingMode;
  readonly regimeModel: GmmDiagRegimeModelV1;
  readonly classifier: LogisticMetaClassifierV1;
}

/** 포트폴리오 실행·비용·지연 정책. */
export interface PortfolioPolicyV1 {
  readonly tranches: number;
  readonly topK: number;
  readonly maxWeight: number;
  readonly noTradeBufferBps: number;
  readonly sellTaxBps: number;
  readonly roundtripCostBps: number;
  readonly executionLagDays: number;
  readonly minEntry60dMedianAdvWon?: number;
}

/** AI Alpha v1 아티팩트 본문 (`artifactId` 제외). */
export interface AiAlphaModelArtifactBodyV1 {
  readonly schemaVersion: AiAlphaSchemaVersion;
  readonly track: AiAlphaTrack;
  readonly horizonDays: AiAlphaHorizonDays;
  readonly trainedThroughDate: string;
  readonly datasetDigest: string;
  readonly featureSpecVersion: string;
  readonly executionLagDays?: number;
  readonly featureNames: readonly string[];
  readonly symbolicAlphas: readonly SelectedSymbolicAlphaV1[];
  readonly linearModel: LinearModelV1;
  readonly gbdtTrees: readonly GbdtBundleV1[];
  readonly ensemblePolicy: EnsemblePolicyV1;
  readonly metaLabeler: MetaLabelerV1;
  readonly portfolioPolicy: PortfolioPolicyV1;
  readonly oosAuditSummary: Readonly<Record<string, unknown>>;
}

/** SHA-256 `artifactId`가 봉인된 AI Alpha v1 모델 아티팩트. */
export interface AiAlphaModelArtifactV1 extends AiAlphaModelArtifactBodyV1 {
  readonly artifactId: string;
}

/** 단일 행 추론 출력 계약. */
export interface AiAlphaInferenceOutput {
  readonly lightgbm: number;
  readonly catboost: number;
  readonly ridge: number;
  readonly symbolic: number;
  readonly alphaScore: number;
  readonly regimeProbs: readonly number[];
  readonly metaWinProb: number;
}

/** 추론 입력 행 타입 (`featureNames` 순서 배열 또는 피처명 매핑). */
export type AiAlphaFeatureRow =
  | readonly (number | null | undefined)[]
  | Readonly<Record<string, number | null | undefined>>;

/** 아티팩트 스키마/계약 검증 실패 오류. */
export class ArtifactValidationError extends Error {
  constructor(message: string) {
    super(`ARTIFACT_VALIDATION_ERROR: ${message}`);
    this.name = 'ArtifactValidationError';
  }
}

/**
 * 아티팩트 `trainedThroughDate` 이전 또는 동일 날짜 추론 시 발생하는 룩어헤드 차단 오류.
 * `shared/research/alpha-2024-2026-engine.ts`의 `LookAheadViolationError`와 동일 시그니처를 유지한다
 * (`shared/quant/**` 경계 규칙상 외부 디렉터리 import 불가).
 */
export class LookAheadViolationError extends Error {
  constructor(message: string) {
    super(`LOOK_AHEAD_VIOLATION: ${message}`);
    this.name = 'LookAheadViolationError';
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const UNARY_OP_SET = new Set<string>([
  ...SYMBOLIC_UNARY_POINTWISE_OPS,
  ...SYMBOLIC_UNARY_CS_OPS,
  ...SYMBOLIC_UNARY_TS_OPS,
]);

const BINARY_OP_SET = new Set<string>([
  ...SYMBOLIC_BINARY_POINTWISE_OPS,
  ...SYMBOLIC_BINARY_TS_OPS,
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * 순수 정수 달력 산술로 `YYYY-MM-DD` 형식 및 실제 달력 존재 여부를 검증한다.
 */
export function assertIsoDate(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new ArtifactValidationError(`${label}은(는) YYYY-MM-DD 문자열이어야 합니다.`);
  }
  const match = ISO_DATE_RE.exec(value);
  if (!match) {
    throw new ArtifactValidationError(`${label}은(는) YYYY-MM-DD 형식이어야 합니다: ${value}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    throw new ArtifactValidationError(`${label}의 월이 유효하지 않습니다: ${value}`);
  }
  const maxDay = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month];
  if (day < 1 || day > maxDay) {
    throw new ArtifactValidationError(`${label}의 일이 유효하지 않습니다: ${value}`);
  }
  return value;
}

function assertFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ArtifactValidationError(`${label}은(는) 유한한 숫자여야 합니다.`);
  }
  return value;
}

const VALID_STANDARD_MISSING_TYPES = new Set<string>(['None', 'Zero', 'NaN']);
const VALID_OBLIVIOUS_NAN_MODES = new Set<string>([
  'Min',
  'Max',
  'Forbidden',
  'AsIs',
  'AsFalse',
  'AsTrue',
]);
const FORBIDDEN_OBJECT_KEYS = new Set<string>(['__proto__']);

function assertSafeInteger(value: unknown, label: string, min?: number, maxExclusive?: number): number {
  const num = assertFiniteNumber(value, label);
  if (!Number.isSafeInteger(num)) {
    throw new ArtifactValidationError(`${label}은(는) 안전한 정수여야 합니다: ${num}`);
  }
  if (min !== undefined && num < min) {
    throw new ArtifactValidationError(`${label}은(는) ${min} 이상이어야 합니다: ${num}`);
  }
  if (maxExclusive !== undefined && num >= maxExclusive) {
    throw new ArtifactValidationError(`${label}은(는) ${maxExclusive} 미만이어야 합니다: ${num}`);
  }
  return num;
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ArtifactValidationError(`${label}은(는) 비어 있지 않은 문자열이어야 합니다.`);
  }
  return value;
}

function assertSha256Hex(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    throw new ArtifactValidationError(`${label}은(는) 64자리 소문자 SHA-256 16진수여야 합니다.`);
  }
  return value;
}

function assertFiniteNumberArray(value: unknown, label: string, expectedLen?: number): number[] {
  if (!Array.isArray(value)) {
    throw new ArtifactValidationError(`${label}은(는) 숫자 배열이어야 합니다.`);
  }
  if (expectedLen !== undefined && value.length !== expectedLen) {
    throw new ArtifactValidationError(
      `${label} 길이가 불일치합니다(기대=${expectedLen}, 실제=${value.length}).`,
    );
  }
  const out: number[] = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    out[i] = assertFiniteNumber(value[i], `${label}[${i}]`);
  }
  return out;
}

function assertFiniteNumberRecord(value: unknown, label: string): Record<string, number> {
  if (!isPlainObject(value)) {
    throw new ArtifactValidationError(`${label}은(는) 객체(문자열→숫자)여야 합니다.`);
  }
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new ArtifactValidationError(`${label}에 금지된 객체 키('${key}')가 포함되었습니다.`);
    }
    out[key] = assertFiniteNumber(value[key], `${label}.${key}`);
  }
  return out;
}

function assertStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw new ArtifactValidationError(`${label}은(는) 문자열 배열이어야 합니다.`);
  }
  const out: string[] = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    out[i] = assertNonEmptyString(value[i], `${label}[${i}]`);
  }
  return out;
}

function assertNoNonFiniteRecursive(value: unknown, label: string, depth: number): void {
  if (depth > 64) {
    throw new ArtifactValidationError(`${label}의 중첩 깊이가 상한(64)을 초과했습니다.`);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ArtifactValidationError(`${label}에 비유한 숫자(${String(value)})가 포함되었습니다.`);
    }
    return;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoNonFiniteRecursive(value[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new ArtifactValidationError(`${label}에 금지된 객체 키('${key}')가 포함되었습니다.`);
      }
      const child = value[key];
      if (child === undefined) {
        throw new ArtifactValidationError(`${label}.${key}에 undefined 값이 포함되었습니다.`);
      }
      assertNoNonFiniteRecursive(child, `${label}.${key}`, depth + 1);
    }
    return;
  }
  throw new ArtifactValidationError(`${label}에 JSON 직렬화 불가 타입(${typeof value})이 포함되었습니다.`);
}

function parseSymbolicAstNode(
  value: unknown,
  label: string,
  depth: number,
  featureNameSet: ReadonlySet<string>,
): SymbolicAstNode {
  if (depth > DEFAULT_MAX_SYMBOLIC_DEPTH) {
    throw new ArtifactValidationError(
      `${label}: 심볼릭 AST 깊이가 상한(${DEFAULT_MAX_SYMBOLIC_DEPTH})을 초과했습니다.`,
    );
  }
  if (!isPlainObject(value)) {
    throw new ArtifactValidationError(`${label}: 심볼릭 AST 노드는 객체여야 합니다.`);
  }
  const op = assertNonEmptyString(value.op, `${label}.op`);
  if (op === 'feature') {
    const name = assertNonEmptyString(value.name, `${label}.name`);
    if (!featureNameSet.has(name)) {
      throw new ArtifactValidationError(
        `${label}.name: featureNames에 존재하지 않는 피처입니다(${name}).`,
      );
    }
    return { op: 'feature', name };
  }
  const isUnary = UNARY_OP_SET.has(op);
  const isBinary = BINARY_OP_SET.has(op);
  if (!isUnary && !isBinary) {
    throw new ArtifactValidationError(`${label}.op: 지원하지 않는 심볼릭 연산자입니다(${op}).`);
  }
  if (!Array.isArray(value.args)) {
    throw new ArtifactValidationError(`${label}.args: 배열이어야 합니다.`);
  }
  const expectedArity = isUnary ? 1 : 2;
  if (value.args.length !== expectedArity) {
    throw new ArtifactValidationError(
      `${label}.args: 연산자 '${op}'는 인자 ${expectedArity}개가 필요합니다(실제=${value.args.length}).`,
    );
  }
  const parsedArgs = value.args.map((arg, idx) =>
    parseSymbolicAstNode(arg, `${label}.args[${idx}]`, depth + 1, featureNameSet),
  );
  return { op: op as SymbolicOperator, args: parsedArgs };
}

function parseStandardTree(
  value: unknown,
  label: string,
  featureCount: number,
): StandardDecisionTreeV1 {
  if (!isPlainObject(value)) {
    throw new ArtifactValidationError(`${label}은(는) 객체여야 합니다.`);
  }
  if (value.kind !== 'standard') {
    throw new ArtifactValidationError(`${label}.kind는 'standard'여야 합니다.`);
  }
  if (!Array.isArray(value.featureIdx) || value.featureIdx.length === 0) {
    throw new ArtifactValidationError(`${label}.featureIdx는 비어 있지 않은 배열이어야 합니다.`);
  }
  const n = value.featureIdx.length;
  const featureIdx = value.featureIdx.map((v, i) =>
    assertSafeInteger(v, `${label}.featureIdx[${i}]`, -1, featureCount),
  );
  const threshold = assertFiniteNumberArray(value.threshold, `${label}.threshold`, n);
  if (!Array.isArray(value.leftChild) || value.leftChild.length !== n) {
    throw new ArtifactValidationError(`${label}.leftChild 길이가 불일치합니다.`);
  }
  const leftChild = value.leftChild.map((v, i) =>
    assertSafeInteger(v, `${label}.leftChild[${i}]`, -1, n),
  );
  if (!Array.isArray(value.rightChild) || value.rightChild.length !== n) {
    throw new ArtifactValidationError(`${label}.rightChild 길이가 불일치합니다.`);
  }
  const rightChild = value.rightChild.map((v, i) =>
    assertSafeInteger(v, `${label}.rightChild[${i}]`, -1, n),
  );
  for (let i = 0; i < n; i += 1) {
    if (featureIdx[i] >= 0 && (leftChild[i] < 0 || rightChild[i] < 0)) {
      throw new ArtifactValidationError(
        `${label}: 내부 노드(${i})는 -1 자식을 가질 수 없습니다(left=${leftChild[i]}, right=${rightChild[i]}).`,
      );
    }
  }
  if (!Array.isArray(value.defaultLeft) || value.defaultLeft.length !== n) {
    throw new ArtifactValidationError(`${label}.defaultLeft 길이가 불일치합니다.`);
  }
  const defaultLeft = value.defaultLeft.map((v, i) => {
    if (typeof v !== 'boolean') {
      throw new ArtifactValidationError(`${label}.defaultLeft[${i}]는 boolean이어야 합니다.`);
    }
    return v;
  });
  const missingType = assertStringArray(value.missingType, `${label}.missingType`);
  if (missingType.length !== n) {
    throw new ArtifactValidationError(`${label}.missingType 길이가 불일치합니다.`);
  }
  for (let i = 0; i < n; i += 1) {
    if (!VALID_STANDARD_MISSING_TYPES.has(missingType[i])) {
      throw new ArtifactValidationError(
        `${label}.missingType[${i}]는 None|Zero|NaN 중 하나여야 합니다(실제=${missingType[i]}).`,
      );
    }
  }
  const leafValue = assertFiniteNumberArray(value.leafValue, `${label}.leafValue`, n);

  return {
    kind: 'standard',
    featureIdx,
    threshold,
    leftChild,
    rightChild,
    defaultLeft,
    missingType,
    leafValue,
  };
}

function parseObliviousTree(
  value: unknown,
  label: string,
  featureCount: number,
): ObliviousDecisionTreeV1 {
  if (!isPlainObject(value)) {
    throw new ArtifactValidationError(`${label}은(는) 객체여야 합니다.`);
  }
  if (value.kind !== 'oblivious') {
    throw new ArtifactValidationError(`${label}.kind는 'oblivious'여야 합니다.`);
  }
  const depth = assertSafeInteger(value.depth, `${label}.depth`, 0);
  if (depth > 30) {
    throw new ArtifactValidationError(`${label}.depth는 30 이하여야 합니다: ${depth}`);
  }
  if (!Array.isArray(value.splits) || value.splits.length !== depth) {
    throw new ArtifactValidationError(
      `${label}.splits 길이가 depth(${depth})와 불일치합니다.`,
    );
  }
  const splits: ObliviousSplitV1[] = value.splits.map((sp, i) => {
    if (!isPlainObject(sp)) {
      throw new ArtifactValidationError(`${label}.splits[${i}]는 객체여야 합니다.`);
    }
    const featureIdx = assertSafeInteger(sp.featureIdx, `${label}.splits[${i}].featureIdx`, 0, featureCount);
    const threshold = assertFiniteNumber(sp.threshold, `${label}.splits[${i}].threshold`);
    const nanMode =
      sp.nanMode === undefined ? undefined : assertNonEmptyString(sp.nanMode, `${label}.splits[${i}].nanMode`);
    if (nanMode !== undefined && !VALID_OBLIVIOUS_NAN_MODES.has(nanMode)) {
      throw new ArtifactValidationError(
        `${label}.splits[${i}].nanMode가 허용 열거값이 아닙니다(실제=${nanMode}).`,
      );
    }
    return nanMode === undefined ? { featureIdx, threshold } : { featureIdx, threshold, nanMode };
  });
  const expectedLeaves = 1 << depth;
  const leafValues = assertFiniteNumberArray(value.leafValues, `${label}.leafValues`, expectedLeaves);
  return { kind: 'oblivious', depth, splits, leafValues };
}

function parseGbdtBundle(value: unknown, label: string, featureCount: number): GbdtBundleV1 {
  if (!isPlainObject(value)) {
    throw new ArtifactValidationError(`${label}은(는) 객체여야 합니다.`);
  }
  const name = assertNonEmptyString(value.name, `${label}.name`);
  const kind = value.kind;
  if (kind !== 'standard' && kind !== 'oblivious') {
    throw new ArtifactValidationError(`${label}.kind는 'standard' 또는 'oblivious'여야 합니다.`);
  }
  const weight = assertFiniteNumber(value.weight, `${label}.weight`);
  const scale = assertFiniteNumber(value.scale, `${label}.scale`);
  const bias = assertFiniteNumber(value.bias, `${label}.bias`);
  if (!Array.isArray(value.trees)) {
    throw new ArtifactValidationError(`${label}.trees는 배열이어야 합니다.`);
  }
  const trees: GbdtTreeV1[] = value.trees.map((t, i) => {
    if (!isPlainObject(t)) {
      throw new ArtifactValidationError(`${label}.trees[${i}]는 객체여야 합니다.`);
    }
    if (t.kind === 'standard') return parseStandardTree(t, `${label}.trees[${i}]`, featureCount);
    if (t.kind === 'oblivious') return parseObliviousTree(t, `${label}.trees[${i}]`, featureCount);
    throw new ArtifactValidationError(`${label}.trees[${i}].kind가 유효하지 않습니다.`);
  });
  return { name, kind, weight, scale, bias, trees };
}

function parseLinearModel(value: unknown): LinearModelV1 {
  if (!isPlainObject(value)) {
    throw new ArtifactValidationError('linearModel은 객체여야 합니다.');
  }
  const modelType = value.modelType;
  if (modelType !== 'ridge' && modelType !== 'huber') {
    throw new ArtifactValidationError("linearModel.modelType은 'ridge' 또는 'huber'여야 합니다.");
  }
  return {
    modelType,
    intercept: assertFiniteNumber(value.intercept, 'linearModel.intercept'),
    weights: assertFiniteNumberRecord(value.weights, 'linearModel.weights'),
    imputationMedians: assertFiniteNumberRecord(value.imputationMedians, 'linearModel.imputationMedians'),
    scaleMeans: assertFiniteNumberRecord(value.scaleMeans, 'linearModel.scaleMeans'),
    scaleStds: assertFiniteNumberRecord(value.scaleStds, 'linearModel.scaleStds'),
  };
}

function parseMetaLabeler(
  value: unknown,
  featureNameSet: ReadonlySet<string>,
): MetaLabelerV1 {
  if (!isPlainObject(value)) {
    throw new ArtifactValidationError('metaLabeler는 객체여야 합니다.');
  }
  const regimeWeights = assertFiniteNumberArray(value.regimeWeights, 'metaLabeler.regimeWeights');
  const thresholdProb = assertFiniteNumber(value.thresholdProb, 'metaLabeler.thresholdProb');
  const targetAnnualVol = assertFiniteNumber(value.targetAnnualVol, 'metaLabeler.targetAnnualVol');
  const drawdownThrottleMaxDd = assertFiniteNumber(
    value.drawdownThrottleMaxDd,
    'metaLabeler.drawdownThrottleMaxDd',
  );
  let sizingMode: AiAlphaMetaSizingMode | undefined;
  if (value.sizingMode !== undefined) {
    if (value.sizingMode !== 'legacy_kelly' && value.sizingMode !== 'calibrated_vol_target') {
      throw new ArtifactValidationError(
        `metaLabeler.sizingMode가 허용되지 않습니다(${String(value.sizingMode)}).`,
      );
    }
    sizingMode = value.sizingMode;
  }

  if (!isPlainObject(value.regimeModel)) {
    throw new ArtifactValidationError('metaLabeler.regimeModel은 객체여야 합니다.');
  }
  const rm = value.regimeModel;
  if (rm.kind !== 'gmm_diag') {
    throw new ArtifactValidationError("metaLabeler.regimeModel.kind는 'gmm_diag'여야 합니다.");
  }
  const nComponents = assertSafeInteger(rm.nComponents, 'metaLabeler.regimeModel.nComponents', 1);
  const rmFeatures = assertStringArray(rm.featureNames, 'metaLabeler.regimeModel.featureNames');
  for (let i = 0; i < rmFeatures.length; i += 1) {
    if (!featureNameSet.has(rmFeatures[i])) {
      throw new ArtifactValidationError(
        `metaLabeler.regimeModel.featureNames[${i}]가 featureNames에 존재하지 않습니다(${rmFeatures[i]}).`,
      );
    }
  }
  const d = rmFeatures.length;
  const rmMedians = assertFiniteNumberArray(rm.imputationMedians, 'metaLabeler.regimeModel.imputationMedians', d);
  const rmMeansS = assertFiniteNumberArray(rm.scaleMeans, 'metaLabeler.regimeModel.scaleMeans', d);
  const rmStdsS = assertFiniteNumberArray(rm.scaleStds, 'metaLabeler.regimeModel.scaleStds', d);
  const rmWeights = assertFiniteNumberArray(rm.weights, 'metaLabeler.regimeModel.weights', nComponents);
  if (!Array.isArray(rm.means) || rm.means.length !== nComponents) {
    throw new ArtifactValidationError('metaLabeler.regimeModel.means 길이가 nComponents와 불일치합니다.');
  }
  const rmMeans = rm.means.map((row, c) =>
    assertFiniteNumberArray(row, `metaLabeler.regimeModel.means[${c}]`, d),
  );
  if (!Array.isArray(rm.covariances) || rm.covariances.length !== nComponents) {
    throw new ArtifactValidationError('metaLabeler.regimeModel.covariances 길이가 nComponents와 불일치합니다.');
  }
  const rmCovs = rm.covariances.map((row, c) =>
    assertFiniteNumberArray(row, `metaLabeler.regimeModel.covariances[${c}]`, d),
  );

  if (!isPlainObject(value.classifier)) {
    throw new ArtifactValidationError('metaLabeler.classifier는 객체여야 합니다.');
  }
  const clf = value.classifier;
  if (clf.kind !== 'logistic_regression') {
    throw new ArtifactValidationError("metaLabeler.classifier.kind는 'logistic_regression'여야 합니다.");
  }
  const clfFeatures = assertStringArray(clf.featureNames, 'metaLabeler.classifier.featureNames');
  const cd = clfFeatures.length;
  const clfMedians = assertFiniteNumberArray(clf.imputationMedians, 'metaLabeler.classifier.imputationMedians', cd);
  const clfMeans = assertFiniteNumberArray(clf.scaleMeans, 'metaLabeler.classifier.scaleMeans', cd);
  const clfStds = assertFiniteNumberArray(clf.scaleStds, 'metaLabeler.classifier.scaleStds', cd);
  const clfIntercept = assertFiniteNumber(clf.intercept, 'metaLabeler.classifier.intercept');
  const clfWeights = assertFiniteNumberArray(clf.weights, 'metaLabeler.classifier.weights', cd);
  if (clfWeights.length !== 1 + nComponents) {
    throw new ArtifactValidationError(
      `metaLabeler.classifier.weights 길이(${clfWeights.length})는 1 + nComponents(${1 + nComponents})와 일치해야 합니다.`,
    );
  }

  return {
    regimeWeights,
    thresholdProb,
    targetAnnualVol,
    drawdownThrottleMaxDd,
    ...(sizingMode !== undefined ? { sizingMode } : {}),
    regimeModel: {
      kind: 'gmm_diag',
      nComponents,
      featureNames: rmFeatures,
      imputationMedians: rmMedians,
      scaleMeans: rmMeansS,
      scaleStds: rmStdsS,
      weights: rmWeights,
      means: rmMeans,
      covariances: rmCovs,
    },
    classifier: {
      kind: 'logistic_regression',
      featureNames: clfFeatures,
      imputationMedians: clfMedians,
      scaleMeans: clfMeans,
      scaleStds: clfStds,
      intercept: clfIntercept,
      weights: clfWeights,
    },
  };
}

/**
 * 임의 입력(`unknown`)을 Fail-Closed 검증하여 `AiAlphaModelArtifactV1`으로 파싱한다.
 *
 * 참고: `artifactId`의 SHA-256 해시 일치는 본 함수에서 64자리 hex 형식만 확인하며,
 * 내용 무결성 검증은 `verifyArtifactIntegrity` 또는 `verifyArtifactJsonIntegrity`로 수행한다.
 */
export function parseAiAlphaArtifactV1(raw: unknown): AiAlphaModelArtifactV1 {
  if (!isPlainObject(raw)) {
    throw new ArtifactValidationError('아티팩트 루트는 JSON 객체여야 합니다.');
  }
  assertNoNonFiniteRecursive(raw, 'artifact', 0);

  if (raw.schemaVersion !== AI_ALPHA_SCHEMA_VERSION) {
    throw new ArtifactValidationError(
      `schemaVersion은 '${AI_ALPHA_SCHEMA_VERSION}'여야 합니다(실제=${String(raw.schemaVersion)}).`,
    );
  }
  const artifactId = assertSha256Hex(raw.artifactId, 'artifactId');

  const track = raw.track;
  if (track !== 'krx_stock_s' && track !== 'krx_etf_e') {
    throw new ArtifactValidationError(`track은 'krx_stock_s' 또는 'krx_etf_e'여야 합니다(실제=${String(track)}).`);
  }

  const horizonDays = raw.horizonDays;
  if (horizonDays !== 5 && horizonDays !== 10 && horizonDays !== 20) {
    throw new ArtifactValidationError(`horizonDays는 5, 10, 20 중 하나여야 합니다(실제=${String(horizonDays)}).`);
  }

  const trainedThroughDate = assertIsoDate(raw.trainedThroughDate, 'trainedThroughDate');
  const datasetDigest = assertSha256Hex(raw.datasetDigest, 'datasetDigest');
  const featureSpecVersion = assertNonEmptyString(raw.featureSpecVersion, 'featureSpecVersion');

  const featureNames = assertStringArray(raw.featureNames, 'featureNames');
  if (featureNames.length === 0) {
    throw new ArtifactValidationError('featureNames는 최소 1개 이상이어야 합니다.');
  }
  const seenFeatures = new Set<string>();
  for (const name of featureNames) {
    if (seenFeatures.has(name)) {
      throw new ArtifactValidationError(`featureNames에 중복 피처명이 존재합니다: ${name}`);
    }
    seenFeatures.add(name);
  }

  if (!Array.isArray(raw.symbolicAlphas)) {
    throw new ArtifactValidationError('symbolicAlphas는 배열이어야 합니다.');
  }
  const symbolicAlphas: SelectedSymbolicAlphaV1[] = raw.symbolicAlphas.map((item, i) => {
    const label = `symbolicAlphas[${i}]`;
    if (!isPlainObject(item)) {
      throw new ArtifactValidationError(`${label}은(는) 객체여야 합니다.`);
    }
    return {
      id: assertNonEmptyString(item.id, `${label}.id`),
      ast: parseSymbolicAstNode(item.ast, `${label}.ast`, 1, seenFeatures),
      weight: assertFiniteNumber(item.weight, `${label}.weight`),
      oosRankIc: assertFiniteNumber(item.oosRankIc, `${label}.oosRankIc`),
      oosIcir: assertFiniteNumber(item.oosIcir, `${label}.oosIcir`),
      depth: assertSafeInteger(item.depth, `${label}.depth`, 1),
      size: assertSafeInteger(item.size, `${label}.size`, 1),
    };
  });

  const linearModel = parseLinearModel(raw.linearModel);

  if (!Array.isArray(raw.gbdtTrees)) {
    throw new ArtifactValidationError('gbdtTrees는 배열이어야 합니다.');
  }
  const gbdtNames = new Set<string>();
  const gbdtTrees = raw.gbdtTrees.map((b, i) => {
    const bundle = parseGbdtBundle(b, `gbdtTrees[${i}]`, featureNames.length);
    if (gbdtNames.has(bundle.name)) {
      throw new ArtifactValidationError(`gbdtTrees에 중복 번들 이름이 존재합니다: ${bundle.name}`);
    }
    gbdtNames.add(bundle.name);
    return bundle;
  });

  if (!isPlainObject(raw.ensemblePolicy)) {
    throw new ArtifactValidationError('ensemblePolicy는 객체여야 합니다.');
  }
  if (raw.ensemblePolicy.scaling !== 'fixed_zscore') {
    throw new ArtifactValidationError("ensemblePolicy.scaling은 'fixed_zscore'여야 합니다.");
  }
  if (!Array.isArray(raw.ensemblePolicy.components)) {
    throw new ArtifactValidationError('ensemblePolicy.components는 배열이어야 합니다.');
  }
  const availableComponents = new Set<string>(gbdtNames);
  availableComponents.add('ridge');
  if (symbolicAlphas.length > 0) {
    availableComponents.add('symbolic');
  }
  const components: EnsembleComponentPolicyV1[] = raw.ensemblePolicy.components.map((c, i) => {
    const label = `ensemblePolicy.components[${i}]`;
    if (!isPlainObject(c)) {
      throw new ArtifactValidationError(`${label}은(는) 객체여야 합니다.`);
    }
    const name = assertNonEmptyString(c.name, `${label}.name`);
    if (!availableComponents.has(name)) {
      throw new ArtifactValidationError(
        `${label}.name: 아티팩트에 존재하지 않는 앙상블 컴포넌트입니다(${name}).`,
      );
    }
    return {
      name,
      weight: assertFiniteNumber(c.weight, `${label}.weight`),
      mean: assertFiniteNumber(c.mean, `${label}.mean`),
      std: assertFiniteNumber(c.std, `${label}.std`),
    };
  });

  const metaLabeler = parseMetaLabeler(raw.metaLabeler, seenFeatures);

  if (!isPlainObject(raw.portfolioPolicy)) {
    throw new ArtifactValidationError('portfolioPolicy는 객체여야 합니다.');
  }
  const pp = raw.portfolioPolicy;
  const executionLagDays = assertSafeInteger(pp.executionLagDays, 'portfolioPolicy.executionLagDays', 1);
  if (raw.executionLagDays !== undefined) {
    const topLag = assertSafeInteger(raw.executionLagDays, 'executionLagDays', 1);
    if (topLag !== executionLagDays) {
      throw new ArtifactValidationError(
        `최상위 executionLagDays(${topLag})와 portfolioPolicy.executionLagDays(${executionLagDays})가 불일치합니다.`,
      );
    }
  }
  const minEntry60dMedianAdvWon =
    pp.minEntry60dMedianAdvWon !== undefined
      ? assertFiniteNumber(pp.minEntry60dMedianAdvWon, 'portfolioPolicy.minEntry60dMedianAdvWon')
      : undefined;
  if (minEntry60dMedianAdvWon !== undefined && minEntry60dMedianAdvWon < 0) {
    throw new ArtifactValidationError(
      `portfolioPolicy.minEntry60dMedianAdvWon은 0 이상이어야 합니다(${minEntry60dMedianAdvWon}).`,
    );
  }
  const portfolioPolicy: PortfolioPolicyV1 = {
    tranches: assertSafeInteger(pp.tranches, 'portfolioPolicy.tranches', 1),
    topK: assertSafeInteger(pp.topK, 'portfolioPolicy.topK', 1),
    maxWeight: assertFiniteNumber(pp.maxWeight, 'portfolioPolicy.maxWeight'),
    noTradeBufferBps: assertFiniteNumber(pp.noTradeBufferBps, 'portfolioPolicy.noTradeBufferBps'),
    sellTaxBps: assertFiniteNumber(pp.sellTaxBps, 'portfolioPolicy.sellTaxBps'),
    roundtripCostBps: assertFiniteNumber(pp.roundtripCostBps, 'portfolioPolicy.roundtripCostBps'),
    executionLagDays,
    ...(minEntry60dMedianAdvWon !== undefined ? { minEntry60dMedianAdvWon } : {}),
  };

  if (!isPlainObject(raw.oosAuditSummary)) {
    throw new ArtifactValidationError('oosAuditSummary는 객체여야 합니다.');
  }
  if (raw.oosAuditSummary.executionLagDays !== undefined) {
    const oosLag = assertSafeInteger(raw.oosAuditSummary.executionLagDays, 'oosAuditSummary.executionLagDays', 1);
    if (oosLag !== executionLagDays) {
      throw new ArtifactValidationError(
        `oosAuditSummary.executionLagDays(${oosLag})와 portfolioPolicy.executionLagDays(${executionLagDays})가 불일치합니다.`,
      );
    }
  }

  const result: AiAlphaModelArtifactV1 = {
    schemaVersion: AI_ALPHA_SCHEMA_VERSION,
    artifactId,
    track,
    horizonDays,
    trainedThroughDate,
    datasetDigest,
    featureSpecVersion,
    ...(raw.executionLagDays !== undefined ? { executionLagDays } : {}),
    featureNames,
    symbolicAlphas,
    linearModel,
    gbdtTrees,
    ensemblePolicy: {
      scaling: 'fixed_zscore',
      components,
    },
    metaLabeler,
    portfolioPolicy,
    oosAuditSummary: raw.oosAuditSummary,
  };
  return result;
}

// ============================================================================
// 최신 장후 AI 스코어 스냅샷(`latest-scores.json`) 생산자 계약 (Phase 3 PR-3A)
// ============================================================================

/** `latest-scores.json` 생산자 스키마 버전. */
export const AI_ALPHA_LATEST_SCORES_SCHEMA = 'ai-alpha-latest-scores/1' as const;

/** 전진검증·최신 스코어 스냅샷 대상 3트랙 식별자 (`krx_stock_s`, `krx_etf_e`, `dual_ab`). */
export const AI_ALPHA_FORWARD_TRACKS = ['krx_stock_s', 'krx_etf_e', 'dual_ab'] as const;
export type AiAlphaForwardTrackId = (typeof AI_ALPHA_FORWARD_TRACKS)[number];

/**
 * 18:15 무주문 전진검증 기본 활성 트랙 목록 (`item:783`: 트랙 E `krx_etf_e` 공식 보류에 따라 트랙 S 단독 `krx_stock_s` 고정).
 */
export const DEFAULT_AI_ALPHA_ACTIVE_FORWARD_TRACKS = ['krx_stock_s'] as const;

/** 트랙별 승격 상태 (무주문 전진검증은 `research_only`에서도 허용되나 승격 가드는 완화하지 않음). */
export const AI_ALPHA_FORWARD_TRACK_STATUSES = [
  'research_only',
  'candidate',
  'paper_probation',
] as const;
export type AiAlphaForwardTrackStatus = (typeof AI_ALPHA_FORWARD_TRACK_STATUSES)[number];

/** `latest-scores.json` 개별 종목 스코어 행 (`AiAlphaLabTab.normalizeLatestScores` 호환). */
export interface AiAlphaLatestScoreRowV1 {
  readonly rank: number;
  readonly code: string;
  readonly name: string | null;
  readonly track: AiAlphaTrack;
  readonly alphaScore: number;
  readonly metaWinProb: number | null;
  readonly targetWeight: number;
}

/** `latest-scores.json` 트랙별 스냅샷 요약 (`krx_stock_s` | `krx_etf_e` | `dual_ab`). */
export interface AiAlphaLatestTrackSnapshotV1 {
  readonly trackId: AiAlphaForwardTrackId;
  readonly portfolioId: string;
  readonly artifactId: string;
  readonly datasetDigest: string;
  readonly horizonDays: number;
  readonly gate1Passed: boolean;
  readonly status: AiAlphaForwardTrackStatus;
  readonly shadowOnly: true;
  readonly regimeProbs: readonly number[];
  readonly regimeLabels: readonly string[];
  readonly targetWeights: Readonly<Record<string, number>> | null;
  readonly scores: readonly AiAlphaLatestScoreRowV1[];
}

/** `latest-scores.json`과 18:15 무주문 전진검증 해시체인의 연결 참조 메타데이터. */
export interface AiAlphaLatestScoresLedgerRefV1 {
  readonly runId: string;
  readonly signalDate: string;
  readonly targetExecDate: string;
  readonly stepIndex: number;
  readonly intentSealSha256: string;
  readonly inputBarsSnapshotSha256: string;
}

/** `latest-scores.json` 확정 생산자 스냅샷 (`ai-alpha-latest-scores/1`). */
export interface AiAlphaLatestScoresSnapshotV1 {
  readonly schemaVersion: typeof AI_ALPHA_LATEST_SCORES_SCHEMA;
  readonly asOfDate: string;
  readonly generatedAt: string;
  readonly track: AiAlphaForwardTrackId;
  readonly artifactId: string;
  readonly datasetDigest: string;
  readonly holdoutSealed: boolean;
  readonly shadowOnly: true;
  readonly regimeProbs: readonly number[];
  readonly regimeLabels: readonly string[];
  readonly scores: readonly AiAlphaLatestScoreRowV1[];
  readonly tracks: Readonly<Partial<Record<AiAlphaForwardTrackId, AiAlphaLatestTrackSnapshotV1>>>;
  readonly ledgerRef?: AiAlphaLatestScoresLedgerRefV1 | null;
}

const VALID_FORWARD_TRACK_SET = new Set<string>(AI_ALPHA_FORWARD_TRACKS);
const VALID_BASE_TRACK_SET = new Set<string>(AI_ALPHA_TRACKS);
const VALID_TRACK_STATUS_SET = new Set<string>(AI_ALPHA_FORWARD_TRACK_STATUSES);
const ISO_8601_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const FORBIDDEN_WEIGHT_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

/**
 * 순수 달력·시각 정수 산술로 ISO 8601 타임스탬프(`YYYY-MM-DDTHH:MM:SS(.sss)?(Z|±HH:MM)`)를 검증한다.
 * (`shared/quant/**` 순수 코어 경계 준수: `Date` 전역 객체 미사용)
 */
function assertIso8601DateTime(value: unknown, label: string): string {
  const s = assertStrictTrimmedNonEmptyString(value, label);
  const match = ISO_8601_DATETIME_RE.exec(s);
  if (!match) {
    throw new ArtifactValidationError(
      `${label}은(는) 타임존이 포함된 유효한 ISO 8601 타임스탬프여야 합니다: ${s}`,
    );
  }
  assertIsoDate(match[1], `${label}.date`);
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    throw new ArtifactValidationError(`${label}의 시각 범위가 유효하지 않습니다: ${s}`);
  }
  if (match[6] !== 'Z') {
    const offSign = match[7];
    const offHour = Number(match[8]);
    const offMinute = Number(match[9]);
    if (offHour < 0 || offHour > 23 || offMinute < 0 || offMinute > 59) {
      throw new ArtifactValidationError(`${label}의 타임존 오프셋이 유효하지 않습니다: ${s}`);
    }
    if (offSign === '-' && offHour === 0 && offMinute === 0) {
      throw new ArtifactValidationError(`${label}에 '-00:00' 오프셋은 허용되지 않습니다: ${s}`);
    }
  }
  return s;
}

function assertStrictTrimmedNonEmptyString(value: unknown, label: string): string {
  const raw = assertNonEmptyString(value, label);
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ArtifactValidationError(`${label}은 공백만으로 구성될 수 없습니다.`);
  }
  if (trimmed !== raw) {
    throw new ArtifactValidationError(`${label}에 앞뒤 공백이 포함될 수 없습니다.`);
  }
  return trimmed;
}

function assertNormalizedTargetWeights(
  value: unknown,
  label: string,
): Readonly<Record<string, number>> | null {
  if (value === null) return null;
  const rec = assertFiniteNumberRecord(value, label);
  let sum = 0;
  for (const [code, weight] of Object.entries(rec)) {
    const trimmed = code.trim();
    if (trimmed.length === 0 || trimmed !== code) {
      throw new ArtifactValidationError(`${label}에 빈 종목 코드 또는 공백 포함 키가 존재합니다.`);
    }
    if (FORBIDDEN_WEIGHT_KEYS.has(trimmed)) {
      throw new ArtifactValidationError(`${label}에 허용되지 않은 키('${trimmed}')가 존재합니다.`);
    }
    if (weight < 0 || weight > 1) {
      throw new ArtifactValidationError(`${label}.${code} 비중(${weight})은 [0, 1] 범위여야 합니다.`);
    }
    sum += weight;
  }
  if (!Number.isFinite(sum) || sum > 1 + 1e-6) {
    throw new ArtifactValidationError(`${label} 비중 합계(${sum})가 1.0을 초과했습니다.`);
  }
  return rec;
}

function assertLatestScoreRows(value: unknown, label: string): readonly AiAlphaLatestScoreRowV1[] {
  if (!Array.isArray(value)) {
    throw new ArtifactValidationError(`${label}는 배열이어야 합니다.`);
  }
  let targetWeightSum = 0;
  const rows = value.map((item, idx) => {
    const prefix = `${label}[${idx}]`;
    if (!isPlainObject(item)) {
      throw new ArtifactValidationError(`${prefix}는 객체여야 합니다.`);
    }
    const rank = assertSafeInteger(item.rank, `${prefix}.rank`, 1);
    const code = assertStrictTrimmedNonEmptyString(item.code, `${prefix}.code`);
    let name: string | null = null;
    if (item.name !== null && item.name !== undefined) {
      name = assertStrictTrimmedNonEmptyString(item.name, `${prefix}.name`);
    }
    const track = assertStrictTrimmedNonEmptyString(item.track, `${prefix}.track`);
    if (!VALID_BASE_TRACK_SET.has(track)) {
      throw new ArtifactValidationError(`${prefix}.track('${track}')가 허용되지 않습니다.`);
    }
    const alphaScore = assertFiniteNumber(item.alphaScore, `${prefix}.alphaScore`);
    let metaWinProb: number | null = null;
    if (item.metaWinProb !== null && item.metaWinProb !== undefined) {
      metaWinProb = assertFiniteNumber(item.metaWinProb, `${prefix}.metaWinProb`);
      if (metaWinProb < 0 || metaWinProb > 1) {
        throw new ArtifactValidationError(`${prefix}.metaWinProb(${metaWinProb})는 [0, 1] 범위여야 합니다.`);
      }
    }
    const rawTargetWeight = assertFiniteNumber(item.targetWeight, `${prefix}.targetWeight`);
    if (rawTargetWeight < 0 || rawTargetWeight > 1) {
      throw new ArtifactValidationError(
        `${prefix}.targetWeight(${rawTargetWeight})는 [0, 1] 범위여야 합니다.`,
      );
    }
    const targetWeight = Object.is(rawTargetWeight, -0) ? 0 : rawTargetWeight;
    targetWeightSum += targetWeight;
    return {
      rank,
      code,
      name,
      track: track as AiAlphaTrack,
      alphaScore,
      metaWinProb,
      targetWeight,
    };
  });
  if (!Number.isFinite(targetWeightSum) || targetWeightSum > 1 + 1e-6) {
    throw new ArtifactValidationError(
      `${label}의 targetWeight 합계(${targetWeightSum})가 1.0을 초과했습니다.`,
    );
  }
  return rows;
}

function assertRegimeLabels(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new ArtifactValidationError(`${label}는 문자열 배열이어야 합니다.`);
  }
  return value.map((item, idx) => assertStrictTrimmedNonEmptyString(item, `${label}[${idx}]`));
}

/**
 * `latest-scores.json` 생산자 스냅샷을 Fail-Closed로 검증한다.
 * `NaN`/`Infinity`, 비중 합 초과, `shadowOnly !== true`, 필수 메타데이터 누락 시 `ArtifactValidationError`를 던진다.
 */
export function validateAiAlphaLatestScoresSnapshot(
  raw: unknown,
): AiAlphaLatestScoresSnapshotV1 {
  if (!isPlainObject(raw)) {
    throw new ArtifactValidationError('latest-scores 스냅샷은 객체여야 합니다.');
  }
  if (raw.schemaVersion !== AI_ALPHA_LATEST_SCORES_SCHEMA) {
    throw new ArtifactValidationError(
      `latest-scores schemaVersion('${String(raw.schemaVersion)}')이 '${AI_ALPHA_LATEST_SCORES_SCHEMA}'와 일치하지 않습니다.`,
    );
  }
  const asOfDate = assertIsoDate(raw.asOfDate, 'asOfDate');
  const generatedAt = assertIso8601DateTime(raw.generatedAt, 'generatedAt');
  const track = assertStrictTrimmedNonEmptyString(raw.track, 'track');
  if (!VALID_FORWARD_TRACK_SET.has(track)) {
    throw new ArtifactValidationError(`track('${track}')이 허용된 전진검증 트랙이 아닙니다.`);
  }
  const artifactId = assertStrictTrimmedNonEmptyString(raw.artifactId, 'artifactId');
  const datasetDigest = assertStrictTrimmedNonEmptyString(raw.datasetDigest, 'datasetDigest');
  if (typeof raw.holdoutSealed !== 'boolean') {
    throw new ArtifactValidationError('holdoutSealed는 boolean이어야 합니다.');
  }
  if (raw.shadowOnly !== true) {
    throw new ArtifactValidationError('shadowOnly는 반드시 true여야 합니다(무주문 전진검증 전용).');
  }
  const regimeProbs = assertFiniteNumberArray(raw.regimeProbs, 'regimeProbs');
  for (let i = 0; i < regimeProbs.length; i += 1) {
    if (regimeProbs[i]! < 0 || regimeProbs[i]! > 1) {
      throw new ArtifactValidationError(`regimeProbs[${i}]는 [0, 1] 범위여야 합니다.`);
    }
  }
  const regimeLabels = assertRegimeLabels(raw.regimeLabels, 'regimeLabels');
  const scores = assertLatestScoreRows(raw.scores, 'scores');

  if (!isPlainObject(raw.tracks)) {
    throw new ArtifactValidationError('tracks는 객체여야 합니다.');
  }
  const tracks: Partial<Record<AiAlphaForwardTrackId, AiAlphaLatestTrackSnapshotV1>> = {};
  for (const [key, val] of Object.entries(raw.tracks)) {
    if (val === undefined) continue;
    if (!VALID_FORWARD_TRACK_SET.has(key)) {
      throw new ArtifactValidationError(`tracks.${key}는 허용되지 않은 트랙 식별자입니다.`);
    }
    const prefix = `tracks.${key}`;
    if (!isPlainObject(val)) {
      throw new ArtifactValidationError(`${prefix}는 객체여야 합니다.`);
    }
    if (val.trackId !== key) {
      throw new ArtifactValidationError(`${prefix}.trackId가 키('${key}')와 불일치합니다.`);
    }
    const portfolioId = assertStrictTrimmedNonEmptyString(
      val.portfolioId,
      `${prefix}.portfolioId`,
    );
    const tArtifactId = assertStrictTrimmedNonEmptyString(val.artifactId, `${prefix}.artifactId`);
    const tDatasetDigest = assertStrictTrimmedNonEmptyString(
      val.datasetDigest,
      `${prefix}.datasetDigest`,
    );
    const horizonDays = assertSafeInteger(val.horizonDays, `${prefix}.horizonDays`, 1);
    if (typeof val.gate1Passed !== 'boolean') {
      throw new ArtifactValidationError(`${prefix}.gate1Passed는 boolean이어야 합니다.`);
    }
    const status = assertStrictTrimmedNonEmptyString(val.status, `${prefix}.status`);
    if (!VALID_TRACK_STATUS_SET.has(status)) {
      throw new ArtifactValidationError(`${prefix}.status('${status}')가 허용되지 않습니다.`);
    }
    if (val.shadowOnly !== true) {
      throw new ArtifactValidationError(`${prefix}.shadowOnly는 반드시 true여야 합니다.`);
    }
    const tRegimeProbs = assertFiniteNumberArray(val.regimeProbs, `${prefix}.regimeProbs`);
    for (let i = 0; i < tRegimeProbs.length; i += 1) {
      if (tRegimeProbs[i]! < 0 || tRegimeProbs[i]! > 1) {
        throw new ArtifactValidationError(`${prefix}.regimeProbs[${i}]는 [0, 1] 범위여야 합니다.`);
      }
    }
    const tRegimeLabels = assertRegimeLabels(val.regimeLabels, `${prefix}.regimeLabels`);
    const targetWeights = assertNormalizedTargetWeights(val.targetWeights, `${prefix}.targetWeights`);
    const tScores = assertLatestScoreRows(val.scores, `${prefix}.scores`);
    tracks[key as AiAlphaForwardTrackId] = {
      trackId: key as AiAlphaForwardTrackId,
      portfolioId,
      artifactId: tArtifactId,
      datasetDigest: tDatasetDigest,
      horizonDays,
      gate1Passed: val.gate1Passed,
      status: status as AiAlphaForwardTrackStatus,
      shadowOnly: true,
      regimeProbs: tRegimeProbs,
      regimeLabels: tRegimeLabels,
      targetWeights,
      scores: tScores,
    };
  }

  if (tracks[track as AiAlphaForwardTrackId] === undefined) {
    throw new ArtifactValidationError(
      `최상위 track('${track}')에 대응하는 tracks.${track} 엔트리가 존재하지 않습니다.`,
    );
  }

  let ledgerRef: AiAlphaLatestScoresLedgerRefV1 | null | undefined;
  if (raw.ledgerRef !== undefined && raw.ledgerRef !== null) {
    if (!isPlainObject(raw.ledgerRef)) {
      throw new ArtifactValidationError('ledgerRef는 객체 또는 null이어야 합니다.');
    }
    ledgerRef = {
      runId: assertStrictTrimmedNonEmptyString(raw.ledgerRef.runId, 'ledgerRef.runId'),
      signalDate: assertIsoDate(raw.ledgerRef.signalDate, 'ledgerRef.signalDate'),
      targetExecDate: assertIsoDate(raw.ledgerRef.targetExecDate, 'ledgerRef.targetExecDate'),
      stepIndex: assertSafeInteger(raw.ledgerRef.stepIndex, 'ledgerRef.stepIndex', 0),
      intentSealSha256: assertSha256Hex(
        raw.ledgerRef.intentSealSha256,
        'ledgerRef.intentSealSha256',
      ),
      inputBarsSnapshotSha256: assertSha256Hex(
        raw.ledgerRef.inputBarsSnapshotSha256,
        'ledgerRef.inputBarsSnapshotSha256',
      ),
    };
  } else if (raw.ledgerRef === null) {
    ledgerRef = null;
  }

  return {
    schemaVersion: AI_ALPHA_LATEST_SCORES_SCHEMA,
    asOfDate,
    generatedAt,
    track: track as AiAlphaForwardTrackId,
    artifactId,
    datasetDigest,
    holdoutSealed: raw.holdoutSealed,
    shadowOnly: true,
    regimeProbs,
    regimeLabels,
    scores,
    tracks,
    ...(ledgerRef !== undefined ? { ledgerRef } : {}),
  };
}
