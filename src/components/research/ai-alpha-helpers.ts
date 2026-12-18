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
  AiAlphaHeadToHeadView,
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
