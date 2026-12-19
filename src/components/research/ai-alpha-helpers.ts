/**
 * AI Alpha Lab 읽기 전용 UI 순수 계약 타입·정규화·판정 헬퍼.
 *
 * - React/DOM/Node 의존성 없이 브라우저와 단위 테스트(`npx tsx --test`) 양쪽에서 결정론적으로 실행된다.
 * - 병렬 PR #510(`shared/quant/ai-alpha/types.ts`)과 독립적으로 `ai-alpha-latest-scores/1` 계약을 정의·정규화한다.
 * - 비유한/손상 필드는 Fail-Closed 원칙으로 `null` 또는 안전 기본값으로 처리하며,
 *   `regimeProbs`는 `.filter()` 제거 없이 인덱스를 보존해 `regimeLabels[i]` 매핑이 밀리지 않도록 보장한다.
 */
import type {
  AiAlphaArtifactMetaEntry,
  AiAlphaArtifactsView,
  AiAlphaHeadToHeadMetricRow,
  AiAlphaHeadToHeadView,
  AiAlphaPhaseDispersionRow,
} from './research-api';

/** `latest-scores.json` V1 스키마 버전 상수 (`PR #510` 생산자 계약). */
export const AI_ALPHA_LATEST_SCORES_SCHEMA_VERSION = 'ai-alpha-latest-scores/1' as const;

/** 스코어 개별 행에 허용되는 단일 트랙 식별자. */
export type AiAlphaLatestScoreRowTrack = 'krx_stock_s' | 'krx_etf_e';

/** `latest-scores.json` 스냅샷·트랙 맵에 허용되는 트랙 식별자. */
export type AiAlphaLatestScoresTrack = 'krx_stock_s' | 'krx_etf_e' | 'dual_ab';

/** 트랙별 승격/관측 상태. */
export type AiAlphaLatestTrackStatus = 'research_only' | 'candidate' | 'paper_probation';

/** 지원 트랙 식별자 고정 순서. */
export const AI_ALPHA_LATEST_SCORES_TRACKS: readonly AiAlphaLatestScoresTrack[] = [
  'krx_stock_s',
  'krx_etf_e',
  'dual_ab',
] as const;

/** `ai-alpha-latest-scores/1` 종목별 스코어 행. */
export interface AiAlphaLatestScoreRowV1 {
  readonly rank: number;
  readonly code: string;
  readonly name: string | null;
  readonly track: AiAlphaLatestScoreRowTrack;
  readonly alphaScore: number;
  readonly metaWinProb: number | null;
  readonly targetWeight: number;
}

/** `ai-alpha-latest-scores/1` 트랙별 스냅샷. */
export interface AiAlphaLatestTrackSnapshotV1 {
  readonly trackId: AiAlphaLatestScoresTrack;
  readonly portfolioId: string;
  readonly artifactId: string;
  readonly datasetDigest: string;
  readonly horizonDays: number;
  readonly gate1Passed: boolean;
  readonly status: AiAlphaLatestTrackStatus;
  readonly shadowOnly: true;
  readonly regimeProbs: readonly number[];
  readonly regimeLabels: readonly string[];
  readonly targetWeights: Readonly<Record<string, number>> | null;
  readonly scores: readonly AiAlphaLatestScoreRowV1[];
}

/** `ai-alpha-latest-scores/1` 해시체인 원장 봉인 참조. */
export interface AiAlphaLatestScoresLedgerRefV1 {
  readonly runId: string;
  readonly signalDate: string;
  readonly targetExecDate: string;
  readonly stepIndex: number;
  readonly intentSealSha256: string;
  readonly inputBarsSnapshotSha256: string;
}

/** `ai-alpha-latest-scores/1` 루트 스냅샷 계약. */
export interface AiAlphaLatestScoresSnapshotV1 {
  readonly schemaVersion: typeof AI_ALPHA_LATEST_SCORES_SCHEMA_VERSION;
  readonly asOfDate: string;
  readonly generatedAt: string;
  readonly track: AiAlphaLatestScoresTrack;
  readonly artifactId: string;
  readonly datasetDigest: string;
  readonly holdoutSealed: boolean;
  readonly shadowOnly: true;
  readonly regimeProbs: readonly number[];
  readonly regimeLabels: readonly string[];
  readonly scores: readonly AiAlphaLatestScoreRowV1[];
  readonly tracks: Readonly<Partial<Record<AiAlphaLatestScoresTrack, AiAlphaLatestTrackSnapshotV1>>>;
  readonly ledgerRef?: AiAlphaLatestScoresLedgerRefV1 | null;
}

/** Gate 1 판정 결과. */
export type GateVerdict = 'PASS' | 'FAIL' | '미확인';

/** Holdout 봉인 상태. */
export type HoldoutSealState = 'sealed' | 'unsealed' | 'unknown';

/** 정규화된 스코어 행(비유한/누락 필드는 `null`). */
export interface NormalizedLatestScoreRow {
  readonly rank: number;
  readonly code: string;
  readonly name: string | null;
  readonly track: AiAlphaLatestScoreRowTrack | null;
  readonly alphaScore: number | null;
  readonly metaWinProb: number | null;
  readonly targetWeight: number | null;
}

/** 정규화된 트랙별 스냅샷(`regimeProbs`는 인덱스 보존). */
export interface NormalizedLatestTrackSnapshot {
  readonly trackId: AiAlphaLatestScoresTrack;
  readonly portfolioId: string | null;
  readonly artifactId: string | null;
  readonly datasetDigest: string | null;
  readonly horizonDays: number | null;
  readonly gate1Passed: boolean | null;
  readonly status: AiAlphaLatestTrackStatus | null;
  readonly shadowOnly: boolean | null;
  readonly regimeProbs: readonly (number | null)[];
  readonly regimeLabels: readonly string[];
  /** `null`=유지 또는 손상 시 미적용, `{}`=명시적 전량 현금. */
  readonly targetWeights: Readonly<Record<string, number>> | null;
  readonly scores: readonly NormalizedLatestScoreRow[];
}

/** 정규화된 `latest-scores` 스냅샷(`regimeProbs`는 인덱스 보존). */
export interface NormalizedLatestScores {
  readonly schemaVersion: typeof AI_ALPHA_LATEST_SCORES_SCHEMA_VERSION | null;
  readonly asOfDate: string | null;
  readonly generatedAt: string | null;
  readonly track: AiAlphaLatestScoresTrack | null;
  readonly artifactId: string | null;
  readonly datasetDigest: string | null;
  readonly holdoutSealed: boolean | null;
  readonly shadowOnly: boolean | null;
  readonly regimeProbs: readonly (number | null)[];
  readonly regimeLabels: readonly string[];
  readonly rows: readonly NormalizedLatestScoreRow[];
  readonly tracks: Readonly<Partial<Record<AiAlphaLatestScoresTrack, NormalizedLatestTrackSnapshot>>>;
  readonly ledgerRef: AiAlphaLatestScoresLedgerRefV1 | null;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MISSING_LABEL = '미제공';

/** 일반 객체(`null`·배열 제외) 여부를 검사한다. */
export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 유한한 숫자만 안전하게 추출한다. */
export function asFiniteNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `[0, 1]` 범위의 유한한 확률/비중 숫자만 안전하게 추출한다. */
export function asUnitProb(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

/** `1` 이상의 정수만 안전하게 추출한다. */
export function asPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

/** `0` 이상의 정수만 안전하게 추출한다. */
export function asNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** 비어 있지 않은 문자열만 안전하게 추출한다. */
export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** `YYYY-MM-DD` 형식 문자열만 안전하게 추출한다. */
function asIsoDateString(value: unknown): string | null {
  const str = asNonEmptyString(value);
  return str !== null && ISO_DATE_RE.test(str) ? str : null;
}

/** 불리언 값만 안전하게 추출한다. */
export function asBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function asScoreRowTrack(value: unknown): AiAlphaLatestScoreRowTrack | null {
  return value === 'krx_stock_s' || value === 'krx_etf_e' ? value : null;
}

function asLatestScoresTrack(value: unknown): AiAlphaLatestScoresTrack | null {
  return value === 'krx_stock_s' || value === 'krx_etf_e' || value === 'dual_ab' ? value : null;
}

function asTrackStatus(value: unknown): AiAlphaLatestTrackStatus | null {
  return value === 'research_only' || value === 'candidate' || value === 'paper_probation' ? value : null;
}

/**
 * `regimeProbs` 배열을 인덱스 보존 방식으로 정규화한다 (`M2`).
 * - `null`, `undefined`, 희소 슬롯, `NaN`, `Infinity`, 음수, `1` 초과 값은 제거하지 않고 `null`로 치환한다.
 */
export function normalizeRegimeProbs(value: unknown): readonly (number | null)[] {
  if (!Array.isArray(value)) return [];
  return Array.from(value, item => asUnitProb(item));
}

/** `regimeLabels` 배열을 `probCount` 길이에 맞춰 안전하게 정규화한다. */
export function normalizeRegimeLabels(value: unknown, probCount: number): readonly string[] {
  const raw = Array.isArray(value) ? value : [];
  const length = Math.max(probCount, raw.length);
  return Array.from({ length }, (_, idx) => asNonEmptyString(raw[idx]) ?? `레짐 ${idx + 1}`);
}

/**
 * `targetWeights` 맵을 Fail-Closed로 정규화한다.
 * - `null`은 비중 유지, 빈 객체 `{}`는 명시적 전량 현금으로 보존한다.
 * - 키가 1개 이상 있는데 하나라도 비유한/범위 외(`[0, 1]` 밖)이면 부분 비중 오적용을 막기 위해 `null`을 반환한다.
 */
function normalizeTargetWeights(value: unknown): Readonly<Record<string, number>> | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0) return {};
  const result: Record<string, number> = {};
  for (const key of keys) {
    const code = key.trim();
    if (code.length === 0 || FORBIDDEN_RECORD_KEYS.has(code)) return null;
    const weight = asUnitProb(value[key]);
    if (weight === null) return null;
    result[code] = weight;
  }
  return result;
}

function normalizeScoreRows(rawList: unknown): readonly NormalizedLatestScoreRow[] {
  if (!Array.isArray(rawList)) return [];
  const rows: NormalizedLatestScoreRow[] = [];
  rawList.forEach((item, idx) => {
    if (!isRecord(item)) return;
    const code = asNonEmptyString(item.code) ?? asNonEmptyString(item.symbol);
    if (!code) return;
    const explicitRank = asPositiveInt(item.rank);
    rows.push({
      rank: explicitRank !== null ? explicitRank : idx + 1,
      code,
      name: asNonEmptyString(item.name),
      track: asScoreRowTrack(item.track),
      alphaScore: asFiniteNum(item.alphaScore ?? item.score),
      metaWinProb: asUnitProb(item.metaWinProb ?? item.metaProb),
      targetWeight: asUnitProb(item.targetWeight ?? item.weight),
    });
  });

  rows.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const scoreA = a.alphaScore ?? Number.NEGATIVE_INFINITY;
    const scoreB = b.alphaScore ?? Number.NEGATIVE_INFINITY;
    return scoreB - scoreA;
  });

  return rows;
}

function normalizeLedgerRef(value: unknown): AiAlphaLatestScoresLedgerRefV1 | null {
  if (!isRecord(value)) return null;
  const runId = asNonEmptyString(value.runId);
  const signalDate = asIsoDateString(value.signalDate);
  const targetExecDate = asIsoDateString(value.targetExecDate);
  const stepIndex = asNonNegativeInt(value.stepIndex);
  const intentSealSha256 = asNonEmptyString(value.intentSealSha256);
  const inputBarsSnapshotSha256 = asNonEmptyString(value.inputBarsSnapshotSha256);
  if (
    runId === null ||
    signalDate === null ||
    targetExecDate === null ||
    stepIndex === null ||
    intentSealSha256 === null ||
    inputBarsSnapshotSha256 === null
  ) {
    return null;
  }
  return {
    runId,
    signalDate,
    targetExecDate,
    stepIndex,
    intentSealSha256,
    inputBarsSnapshotSha256,
  };
}

function normalizeTracks(
  value: unknown,
): Readonly<Partial<Record<AiAlphaLatestScoresTrack, NormalizedLatestTrackSnapshot>>> {
  if (!isRecord(value)) return {};
  const result: Partial<Record<AiAlphaLatestScoresTrack, NormalizedLatestTrackSnapshot>> = {};
  for (const key of AI_ALPHA_LATEST_SCORES_TRACKS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const entry = value[key];
    if (!isRecord(entry)) continue;
    if (entry.trackId !== undefined && asLatestScoresTrack(entry.trackId) !== key) {
      continue;
    }
    const regimeProbs = normalizeRegimeProbs(entry.regimeProbs ?? entry.regime_probs);
    const regimeLabels = normalizeRegimeLabels(entry.regimeLabels ?? entry.regime_labels, regimeProbs.length);
    result[key] = {
      trackId: key,
      portfolioId: asNonEmptyString(entry.portfolioId),
      artifactId: asNonEmptyString(entry.artifactId),
      datasetDigest: asNonEmptyString(entry.datasetDigest),
      horizonDays: asPositiveInt(entry.horizonDays),
      gate1Passed: asBool(entry.gate1Passed),
      status: asTrackStatus(entry.status),
      shadowOnly: asBool(entry.shadowOnly),
      regimeProbs,
      regimeLabels,
      targetWeights: normalizeTargetWeights(entry.targetWeights),
      scores: normalizeScoreRows(entry.scores),
    };
  }
  return result;
}

/**
 * `latest-scores` 스냅샷(`ai-alpha-latest-scores/1` 또는 Phase 2 폴백 객체)을 안전하게 정규화한다 (`M1`·`M2`).
 * - 스냅샷이 일반 객체가 아니거나 지원하지 않는 `schemaVersion` 문자열이면 `null`을 반환한다(Fail-Closed).
 */
export function normalizeLatestScores(snapshot: unknown): NormalizedLatestScores | null {
  if (!isRecord(snapshot)) return null;

  const rawSchemaVersion = asNonEmptyString(snapshot.schemaVersion);
  if (rawSchemaVersion !== null && rawSchemaVersion !== AI_ALPHA_LATEST_SCORES_SCHEMA_VERSION) {
    return null;
  }
  const schemaVersion = rawSchemaVersion === AI_ALPHA_LATEST_SCORES_SCHEMA_VERSION ? rawSchemaVersion : null;

  const asOfDate = asNonEmptyString(snapshot.asOfDate) ?? asNonEmptyString(snapshot.as_of_date);
  const generatedAt = asNonEmptyString(snapshot.generatedAt);
  const track = asLatestScoresTrack(snapshot.track);
  const artifactId = asNonEmptyString(snapshot.artifactId);
  const datasetDigest = asNonEmptyString(snapshot.datasetDigest);
  const holdoutSealed = asBool(snapshot.holdoutSealed);
  const shadowOnly = asBool(snapshot.shadowOnly);
  const regimeProbs = normalizeRegimeProbs(snapshot.regimeProbs ?? snapshot.regime_probs);
  const regimeLabels = normalizeRegimeLabels(snapshot.regimeLabels ?? snapshot.regime_labels, regimeProbs.length);

  const rawList = Array.isArray(snapshot.scores)
    ? snapshot.scores
    : Array.isArray(snapshot.observations)
      ? snapshot.observations
      : [];
  const rows = normalizeScoreRows(rawList);
  const tracks = normalizeTracks(snapshot.tracks);
  const ledgerRef = normalizeLedgerRef(snapshot.ledgerRef);

  return {
    schemaVersion,
    asOfDate,
    generatedAt,
    track,
    artifactId,
    datasetDigest,
    holdoutSealed,
    shadowOnly,
    regimeProbs,
    regimeLabels,
    rows,
    tracks,
    ledgerRef,
  };
}

/**
 * 개별 아티팩트의 Gate 1 판정을 실제 응답 필드만으로 해석한다 (`M3`).
 * - `verified === true`라도 `overallGate1`·`gate1Passed`가 모두 미제공(`null`/`undefined`)이면
 *   `PASS`나 `FAIL`로 오표시하지 않고 `미확인`을 반환한다.
 */
export function resolveArtifactGate1(
  entry: Pick<AiAlphaArtifactMetaEntry, 'verified' | 'gate1Passed' | 'oosAuditSummary'>,
): { verdict: GateVerdict; source: string } {
  if (!entry.verified) {
    return { verdict: '미확인', source: '무결성 검증 실패' };
  }
  const summary = isRecord(entry.oosAuditSummary) ? entry.oosAuditSummary : null;
  const kc = summary && isRecord(summary.killCriteria) ? summary.killCriteria : null;
  const overall = kc ? asNonEmptyString(kc.overallGate1) : null;
  if (overall === 'PASS') return { verdict: 'PASS', source: 'overallGate1' };
  if (overall === 'FAIL') return { verdict: 'FAIL', source: 'overallGate1' };

  const topGate1 = asBool(entry.gate1Passed);
  if (topGate1 === true) return { verdict: 'PASS', source: 'gate1Passed' };
  if (topGate1 === false) return { verdict: 'FAIL', source: 'gate1Passed' };

  const summaryGate1 = summary ? asBool(summary.gate1Passed) : null;
  if (summaryGate1 === true) return { verdict: 'PASS', source: 'oosAuditSummary.gate1Passed' };
  if (summaryGate1 === false) return { verdict: 'FAIL', source: 'oosAuditSummary.gate1Passed' };

  return { verdict: '미확인', source: 'gate1Passed 미제공' };
}

/** Gate 판정을 `.sv2-pill` 톤으로 매핑한다. */
export function gatePillTone(verdict: GateVerdict): 'teal' | 'danger' | 'neutral' {
  if (verdict === 'PASS') return 'teal';
  if (verdict === 'FAIL') return 'danger';
  return 'neutral';
}

/** 트랙 식별자를 읽기 쉬운 한국어 라벨로 변환한다. */
export function formatTrackLabel(track: string | null | undefined): string {
  if (track === 'krx_stock_s') return 'krx_stock_s (국내 주식)';
  if (track === 'krx_etf_e') return 'krx_etf_e (국내 ETF)';
  if (track === 'dual_ab') return 'dual_ab (주식+ETF 듀얼)';
  if (track === 'all') return '전체';
  return track ? track : MISSING_LABEL;
}

/** 트랙 상태를 읽기 쉬운 한국어 라벨로 변환한다. */
export function formatTrackStatusLabel(status: AiAlphaLatestTrackStatus | null): string {
  if (status === 'research_only') return '연구 전용';
  if (status === 'candidate') return '후보';
  if (status === 'paper_probation') return '모의 관측';
  return MISSING_LABEL;
}

/** 아티팩트 목록과 스냅샷에서 실제 Holdout 봉인 상태를 판별한다. */
export function resolveHoldoutSealState(
  artifactsView: AiAlphaArtifactsView | null,
  headToHeadView: AiAlphaHeadToHeadView | null,
): HoldoutSealState {
  const flags: boolean[] = [];
  const snapshotSealed =
    headToHeadView?.available && isRecord(headToHeadView.snapshot)
      ? asBool(headToHeadView.snapshot.holdoutSealed)
      : null;
  if (snapshotSealed !== null) {
    flags.push(snapshotSealed);
  }
  if (artifactsView?.available) {
    for (const entry of artifactsView.artifacts) {
      if (!entry.verified || !isRecord(entry.oosAuditSummary)) continue;
      const artSealed = asBool(entry.oosAuditSummary.holdoutSealed);
      if (artSealed !== null) {
        flags.push(artSealed);
      }
    }
  }
  if (flags.length === 0) return 'unknown';
  if (flags.some(flag => flag === false)) return 'unsealed';
  return 'sealed';
}

/** 스코어 종목 표시명(`종목명 (코드)` 또는 코드 단독 안전 폴백)을 포맷한다. */
export function formatScoreInstrumentLabel(code: string, name: string | null): string {
  const cleanCode = code.trim();
  const cleanName = name?.trim() ?? '';
  return cleanName.length > 0 ? `${cleanName} (${cleanCode})` : cleanCode;
}

/** 값을 `[min, max]` 범위로 안전하게 클램핑한다. */
function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export interface HeadToHeadChartRow {
  readonly key: string;
  readonly strategyId: string;
  readonly label: string;
  readonly category: string;
  readonly totalReturnPct: number | null;
  readonly maxDrawdownPct: number | null;
  readonly sharpe: number | null;
  readonly returnOffsetPct: number;
  readonly returnWidthPct: number;
  readonly returnDirection: 'pos' | 'neg' | 'none';
  readonly mddWidthPct: number;
  readonly sharpeOffsetPct: number;
  readonly sharpeWidthPct: number;
  readonly sharpeDirection: 'pos' | 'neg' | 'none';
}

export interface HeadToHeadChartModel {
  readonly rows: readonly HeadToHeadChartRow[];
  readonly returnZeroPct: number;
  readonly sharpeZeroPct: number;
  readonly hasAnyReturn: boolean;
  readonly hasAnyMdd: boolean;
  readonly hasAnySharpe: boolean;
}

function computeZeroAxisMetrics(values: readonly (number | null)[]): {
  readonly minVal: number;
  readonly maxVal: number;
  readonly span: number;
  readonly zeroPct: number;
  readonly hasAny: boolean;
} {
  const valid = values.filter((v): v is number => v !== null);
  if (valid.length === 0) {
    return { minVal: 0, maxVal: 0, span: 0, zeroPct: 0, hasAny: false };
  }
  const minVal = Math.min(0, ...valid);
  const maxVal = Math.max(0, ...valid);
  const span = maxVal - minVal;
  const zeroPct = span > 0 ? clampNumber(((0 - minVal) / span) * 100, 0, 100) : 0;
  return { minVal, maxVal, span, zeroPct, hasAny: true };
}

function computeSignedBar(
  value: number | null,
  axis: { readonly span: number; readonly zeroPct: number },
): { readonly offsetPct: number; readonly widthPct: number; readonly direction: 'pos' | 'neg' | 'none' } {
  if (value === null || axis.span <= 0) {
    return { offsetPct: axis.zeroPct, widthPct: 0, direction: 'none' };
  }
  if (value >= 0) {
    const widthPct = clampNumber((value / axis.span) * 100, 0, 100 - axis.zeroPct);
    return { offsetPct: axis.zeroPct, widthPct, direction: 'pos' };
  }
  const widthPct = clampNumber((Math.abs(value) / axis.span) * 100, 0, axis.zeroPct);
  return { offsetPct: clampNumber(axis.zeroPct - widthPct, 0, 100), widthPct, direction: 'neg' };
}

/**
 * AI vs 인간 전략 정면 승부 차트(누적 수익률 · 최대낙폭 MDD · 샤프비율)용 정규화 모델을 계산한다.
 * - 비용 배수(`1×` / `2×`) 필터링된 행 배열을 받아 0 기준선과 막대 기하 비율을 결정론적으로 산출한다.
 */
export function buildHeadToHeadChartModel(
  rows: readonly AiAlphaHeadToHeadMetricRow[],
): HeadToHeadChartModel {
  const returns = rows.map(row => asFiniteNum(row.totalReturnPct));
  const mdds = rows.map(row => asFiniteNum(row.maxDrawdownPct));
  const sharpes = rows.map(row => asFiniteNum(row.sharpe));

  const returnAxis = computeZeroAxisMetrics(returns);
  const sharpeAxis = computeZeroAxisMetrics(sharpes);
  const validAbsMdds = mdds.filter((v): v is number => v !== null).map(v => Math.abs(v));
  const maxAbsMdd = validAbsMdds.length > 0 ? Math.max(...validAbsMdds, 1) : 0;

  const chartRows: HeadToHeadChartRow[] = rows.map((row, idx) => {
    const totalReturnPct = returns[idx] ?? null;
    const maxDrawdownPct = mdds[idx] ?? null;
    const sharpe = sharpes[idx] ?? null;
    const retBar = computeSignedBar(totalReturnPct, returnAxis);
    const sharpeBar = computeSignedBar(sharpe, sharpeAxis);
    const mddWidthPct =
      maxDrawdownPct !== null && maxAbsMdd > 0
        ? clampNumber((Math.abs(maxDrawdownPct) / maxAbsMdd) * 100, 0, 100)
        : 0;

    return {
      key: `${row.strategyId}-${row.costMultiplier}-${row.taxMode ?? ''}-${idx}`,
      strategyId: row.strategyId,
      label: row.label,
      category: row.category,
      totalReturnPct,
      maxDrawdownPct,
      sharpe,
      returnOffsetPct: retBar.offsetPct,
      returnWidthPct: retBar.widthPct,
      returnDirection: retBar.direction,
      mddWidthPct,
      sharpeOffsetPct: sharpeBar.offsetPct,
      sharpeWidthPct: sharpeBar.widthPct,
      sharpeDirection: sharpeBar.direction,
    };
  });

  return {
    rows: chartRows,
    returnZeroPct: returnAxis.zeroPct,
    sharpeZeroPct: sharpeAxis.zeroPct,
    hasAnyReturn: returnAxis.hasAny,
    hasAnyMdd: validAbsMdds.length > 0,
    hasAnySharpe: sharpeAxis.hasAny,
  };
}

export interface PhaseDispersionChartRow {
  readonly strategyId: string;
  readonly label: string;
  readonly isAiLike: boolean;
  readonly minPct: number | null;
  readonly maxPct: number | null;
  readonly medianPct: number | null;
  readonly rangePct: number | null;
  readonly stdPct: number | null;
  readonly isZeroDispersion: boolean;
  readonly barStartPct: number;
  readonly barWidthPct: number;
  readonly medianPosPct: number | null;
  readonly dotPositionsPct: readonly number[];
}

export interface PhaseDispersionChartModel {
  readonly rows: readonly PhaseDispersionChartRow[];
  readonly domainMinPct: number;
  readonly domainMaxPct: number;
  readonly hasValidData: boolean;
}

const AI_PHASE_STRATEGY_TOKEN_RE =
  /(?:^|[\s_\-(/,])(?:ai|alpha|tranche|5d)(?=$|[\s_\-)/,])|5일/i;

/**
 * 5요일 위상 분산(요일 운 편차) 범위 바 차트 모델을 계산한다.
 * - 인간 전략의 넓은 요일 편차와 AI 5일 분할(`0%p` 편차)을 동일 가로축에서 대조한다.
 */
export function buildPhaseDispersionChartModel(
  rows: readonly AiAlphaPhaseDispersionRow[],
): PhaseDispersionChartModel {
  const parsed = rows.map(row => {
    const offsets = Array.isArray(row.totalReturnsByOffsetPct)
      ? row.totalReturnsByOffsetPct.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
      : [];
    const medianPct = asFiniteNum(row.medianTotalReturnPct);
    const stdPct = asFiniteNum(row.stdTotalReturnPct);
    const explicitRange = asFiniteNum(row.rangeTotalReturnPct);
    const minPct = offsets.length > 0 ? Math.min(...offsets) : medianPct;
    const maxPct = offsets.length > 0 ? Math.max(...offsets) : medianPct;
    const rangePct =
      explicitRange !== null
        ? Math.max(0, explicitRange)
        : minPct !== null && maxPct !== null
          ? Math.max(0, maxPct - minPct)
          : null;
    return { row, offsets, minPct, maxPct, medianPct, stdPct, rangePct };
  });

  const allPoints: number[] = [];
  for (const item of parsed) {
    if (item.offsets.length > 0) {
      allPoints.push(...item.offsets);
    } else if (item.medianPct !== null) {
      allPoints.push(item.medianPct);
    }
  }

  if (allPoints.length === 0) {
    return { rows: [], domainMinPct: 0, domainMaxPct: 0, hasValidData: false };
  }

  const rawMin = Math.min(...allPoints);
  const rawMax = Math.max(...allPoints);
  const rawSpan = rawMax - rawMin;
  const pad = rawSpan > 0 ? rawSpan * 0.08 : 2;
  const domainMinPct = rawMin - pad;
  const domainMaxPct = rawMax + pad;
  const domainSpan = domainMaxPct - domainMinPct;
  const toPos = (value: number): number =>
    domainSpan > 0 ? clampNumber(((value - domainMinPct) / domainSpan) * 100, 0, 100) : 50;

  const chartRows: PhaseDispersionChartRow[] = parsed.map(item => {
    const isAiLike =
      AI_PHASE_STRATEGY_TOKEN_RE.test(item.row.strategyId) ||
      AI_PHASE_STRATEGY_TOKEN_RE.test(item.row.label);
    const isZeroDispersion = item.rangePct !== null && item.rangePct < 0.005;
    const barStartPct = item.minPct !== null ? toPos(item.minPct) : 50;
    const barEndPct = item.maxPct !== null ? toPos(item.maxPct) : barStartPct;
    return {
      strategyId: item.row.strategyId,
      label: item.row.label,
      isAiLike,
      minPct: item.minPct,
      maxPct: item.maxPct,
      medianPct: item.medianPct,
      rangePct: item.rangePct,
      stdPct: item.stdPct,
      isZeroDispersion,
      barStartPct,
      barWidthPct: Math.max(0, barEndPct - barStartPct),
      medianPosPct: item.medianPct !== null ? toPos(item.medianPct) : null,
      dotPositionsPct: item.offsets.map(toPos),
    };
  });

  return {
    rows: chartRows,
    domainMinPct,
    domainMaxPct,
    hasValidData: true,
  };
}

export interface PortfolioHoldingBar {
  readonly code: string;
  readonly name: string | null;
  readonly displayLabel: string;
  readonly weightPct: number;
  readonly barWidthPct: number;
  readonly exceedsCap: boolean;
  readonly rank: number | null;
}

export interface PortfolioAllocationModel {
  readonly hasExplicitWeights: boolean;
  readonly isExplicitAllCash: boolean;
  readonly mixedTracksWithoutUnifiedWeights: boolean;
  readonly equityPct: number | null;
  readonly cashPct: number | null;
  readonly rawEquitySumPct: number | null;
  readonly singleStockCapPct: number;
  readonly scaleMaxPct: number;
  readonly capLinePosPct: number;
  readonly holdings: readonly PortfolioHoldingBar[];
  readonly zeroWeightRankedCount: number;
}

/**
 * 오늘의 AI 포트폴리오 배분(주식 투자 비중 vs 현금 방어 비중, 종목별 목표 비중 막대) 모델을 계산한다.
 * - 합계 비중은 `[0, 100]` 범위로 안전하게 클램핑해 현금 방어 비중(`1 - 합계`)이 음수가 되지 않도록 보장한다.
 * - `dual_ab` 병합 보기나 복수 트랙 행이 섞인 상태에서 통합 `targetWeights` 맵이 없을 때는
 *   서로 다른 트랙 비중의 단순 합산 왜곡을 막기 위해 Fail-Closed(`mixedTracksWithoutUnifiedWeights: true`)로 처리한다.
 */
export function buildPortfolioAllocationModel(
  rows: readonly NormalizedLatestScoreRow[],
  targetWeights: Readonly<Record<string, number>> | null,
  singleStockCapPct = 12,
  options?: { readonly isMergedDualView?: boolean },
): PortfolioAllocationModel {
  const rowByCode = new Map<string, NormalizedLatestScoreRow>();
  const distinctRowTracks = new Set<AiAlphaLatestScoreRowTrack>();
  let zeroWeightRankedCount = 0;
  for (const row of rows) {
    if (!rowByCode.has(row.code)) {
      rowByCode.set(row.code, row);
    }
    if (row.track !== null) {
      distinctRowTracks.add(row.track);
    }
    if (row.targetWeight !== null && row.targetWeight === 0) {
      zeroWeightRankedCount += 1;
    }
  }

  const positiveEntries: Array<{
    code: string;
    name: string | null;
    weightRatio: number;
    rank: number | null;
  }> = [];

  let hasExplicitWeights = false;
  let isExplicitAllCash = false;
  let mixedTracksWithoutUnifiedWeights = false;

  if (targetWeights !== null) {
    hasExplicitWeights = true;
    const keys = Object.keys(targetWeights);
    if (keys.length === 0) {
      isExplicitAllCash = true;
    } else {
      for (const code of keys) {
        const weight = asUnitProb(targetWeights[code]);
        if (weight === null || weight <= 0) continue;
        const matchedRow = rowByCode.get(code);
        positiveEntries.push({
          code,
          name: matchedRow?.name ?? null,
          weightRatio: weight,
          rank: matchedRow?.rank ?? null,
        });
      }
      if (positiveEntries.length === 0) {
        isExplicitAllCash = true;
      }
    }
  } else if (options?.isMergedDualView || distinctRowTracks.size > 1) {
    mixedTracksWithoutUnifiedWeights = true;
  } else {
    const validWeightRows = rows.filter(
      (row): row is NormalizedLatestScoreRow & { readonly targetWeight: number } => row.targetWeight !== null,
    );
    if (validWeightRows.length > 0) {
      hasExplicitWeights = true;
      const seenCodes = new Set<string>();
      for (const row of validWeightRows) {
        if (seenCodes.has(row.code)) continue;
        seenCodes.add(row.code);
        if (row.targetWeight > 0) {
          positiveEntries.push({
            code: row.code,
            name: row.name,
            weightRatio: row.targetWeight,
            rank: row.rank,
          });
        }
      }
      if (positiveEntries.length === 0) {
        isExplicitAllCash = true;
      }
    }
  }

  if (!hasExplicitWeights) {
    return {
      hasExplicitWeights: false,
      isExplicitAllCash: false,
      mixedTracksWithoutUnifiedWeights,
      equityPct: null,
      cashPct: null,
      rawEquitySumPct: null,
      singleStockCapPct,
      scaleMaxPct: Math.max(singleStockCapPct * 1.25, 15),
      capLinePosPct: clampNumber((singleStockCapPct / Math.max(singleStockCapPct * 1.25, 15)) * 100, 0, 100),
      holdings: [],
      zeroWeightRankedCount,
    };
  }

  positiveEntries.sort((a, b) => {
    if (b.weightRatio !== a.weightRatio) return b.weightRatio - a.weightRatio;
    const rankA = a.rank ?? Number.POSITIVE_INFINITY;
    const rankB = b.rank ?? Number.POSITIVE_INFINITY;
    return rankA - rankB;
  });

  const rawSumRatio = positiveEntries.reduce((acc, item) => acc + item.weightRatio, 0);
  const clampedEquityRatio = clampNumber(rawSumRatio, 0, 1);
  const clampedCashRatio = clampNumber(1 - clampedEquityRatio, 0, 1);

  const maxHoldingPct = positiveEntries.reduce((acc, item) => Math.max(acc, item.weightRatio * 100), 0);
  const scaleMaxPct = Math.max(singleStockCapPct * 1.25, maxHoldingPct, 15);
  const capLinePosPct = clampNumber((singleStockCapPct / scaleMaxPct) * 100, 0, 100);

  const holdings: PortfolioHoldingBar[] = positiveEntries.map(item => {
    const weightPct = item.weightRatio * 100;
    return {
      code: item.code,
      name: item.name,
      displayLabel: formatScoreInstrumentLabel(item.code, item.name),
      weightPct,
      barWidthPct: clampNumber((weightPct / scaleMaxPct) * 100, 0, 100),
      exceedsCap: weightPct > singleStockCapPct + 0.005,
      rank: item.rank,
    };
  });

  return {
    hasExplicitWeights: true,
    isExplicitAllCash,
    mixedTracksWithoutUnifiedWeights: false,
    equityPct: clampedEquityRatio * 100,
    cashPct: clampedCashRatio * 100,
    rawEquitySumPct: rawSumRatio * 100,
    singleStockCapPct,
    scaleMaxPct,
    capLinePosPct,
    holdings,
    zeroWeightRankedCount,
  };
}

export interface RegimeInsightSummary {
  readonly dominantIndex: number | null;
  readonly dominantLabel: string | null;
  readonly dominantProbPct: number | null;
  readonly validCount: number;
  readonly missingCount: number;
  readonly summaryText: string;
}

/**
 * 시장 국면(레짐) 확률 배열에서 인덱스 보존(`M2`)을 유지한 채 우세 국면과 쉬운 1줄 해석을 생성한다.
 */
export function summarizeRegimeInsight(
  probs: readonly (number | null)[],
  labels: readonly string[],
): RegimeInsightSummary {
  let dominantIndex: number | null = null;
  let dominantProb = -1;
  let validCount = 0;
  let missingCount = 0;

  for (let idx = 0; idx < probs.length; idx++) {
    const prob = probs[idx];
    if (prob === null || !Number.isFinite(prob) || prob < 0 || prob > 1) {
      missingCount += 1;
      continue;
    }
    validCount += 1;
    if (prob > dominantProb) {
      dominantProb = prob;
      dominantIndex = idx;
    }
  }

  if (dominantIndex === null || validCount === 0) {
    return {
      dominantIndex: null,
      dominantLabel: null,
      dominantProbPct: null,
      validCount: 0,
      missingCount,
      summaryText: '유효한 레짐 확률이 없어 현재 시장 국면을 판정할 수 없습니다(미확인).',
    };
  }

  const dominantLabel = labels[dominantIndex] ?? `레짐 ${dominantIndex + 1}`;
  const dominantProbPct = clampNumber(dominantProb * 100, 0, 100);
  const missingSuffix = missingCount > 0 ? ' (일부 국면 확률은 미확인)' : '';

  let baseSummary: string;
  if (/하락|고변동|방어|약세|위기|bear|stress|defens/i.test(dominantLabel)) {
    baseSummary = `${dominantLabel} 우세(${dominantProbPct.toFixed(1)}%): 변동성과 손실 위험이 높아 현금 방어 비중을 우선 확보하며 보수적으로 관찰하는 국면입니다.`;
  } else if (/횡보|중립|혼조|sideways|neutral/i.test(dominantLabel)) {
    baseSummary = `${dominantLabel} 우세(${dominantProbPct.toFixed(1)}%): 방향성이 뚜렷하지 않아 성급한 추격 매매를 줄이고 분산·현금 방어 비중을 유지하는 국면입니다.`;
  } else if (/상승|저변동|위험선호|강세|bull|risk.?on/i.test(dominantLabel)) {
    baseSummary = `${dominantLabel} 우세(${dominantProbPct.toFixed(1)}%): 비교적 안정적인 상승 추세 국면으로, 종목당 상한(12%) 안에서 분산 포트폴리오를 관찰합니다.`;
  } else {
    baseSummary = `${dominantLabel} 국면이 ${dominantProbPct.toFixed(1)}%로 가장 우세합니다.`;
  }

  return {
    dominantIndex,
    dominantLabel,
    dominantProbPct,
    validCount,
    missingCount,
    summaryText: `${baseSummary}${missingSuffix}`,
  };
}

export interface WfoFoldChartBar {
  readonly key: string;
  readonly foldLabel: string;
  readonly testStart: string | null;
  readonly testEnd: string | null;
  readonly totalReturnPct: number | null;
  readonly sharpe: number | null;
  readonly direction: 'pos' | 'neg' | 'flat' | 'missing';
  readonly barHeightPct: number;
}

export interface WfoFoldChartModel {
  readonly bars: readonly WfoFoldChartBar[];
  readonly positiveCount: number;
  readonly validCount: number;
  readonly totalCount: number;
  readonly maxAbsPct: number;
}

/**
 * 과거 Walk-Forward(WFO Fold) 구간별 수익률 막대 차트 모델을 계산한다.
 * - `fold.totalReturn`은 비율(예: `0.1425` → `+14.25%`) 기준이며, 비유한/누락 값은 `missing`으로 안전 표시한다.
 */
export function buildWfoFoldChartModel(
  folds: readonly Readonly<Record<string, unknown>>[],
): WfoFoldChartModel {
  const parsed = folds.map((fold, idx) => {
    const foldIdNum = asFiniteNum(fold.foldId);
    const foldNum = foldIdNum !== null ? Math.round(foldIdNum) : idx + 1;
    const rawRet = asFiniteNum(fold.totalReturn);
    const totalReturnPct = rawRet !== null ? rawRet * 100 : null;
    const sharpe = asFiniteNum(fold.sharpe);
    return {
      key: `fold-${foldNum}-${idx}`,
      foldLabel: `F${foldNum}`,
      testStart: asNonEmptyString(fold.testStart),
      testEnd: asNonEmptyString(fold.testEnd),
      totalReturnPct,
      sharpe,
    };
  });

  const validReturns = parsed
    .map(item => item.totalReturnPct)
    .filter((v): v is number => v !== null);
  const maxAbsPct = validReturns.length > 0 ? Math.max(...validReturns.map(v => Math.abs(v)), 1) : 1;
  const positiveCount = validReturns.filter(v => v > 0).length;

  const bars: WfoFoldChartBar[] = parsed.map(item => {
    if (item.totalReturnPct === null) {
      return {
        ...item,
        direction: 'missing',
        barHeightPct: 0,
      };
    }
    const direction = item.totalReturnPct > 0 ? 'pos' : item.totalReturnPct < 0 ? 'neg' : 'flat';
    const barHeightPct =
      direction === 'flat'
        ? 0
        : clampNumber((Math.abs(item.totalReturnPct) / maxAbsPct) * 100, 6, 100);
    return {
      ...item,
      direction,
      barHeightPct,
    };
  });

  return {
    bars,
    positiveCount,
    validCount: validReturns.length,
    totalCount: folds.length,
    maxAbsPct,
  };
}
