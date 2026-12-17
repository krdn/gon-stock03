/**
 * 전략 연구 백엔드(server/research/*) 공통 타입·오류·검증 유틸리티.
 * - Plane L 실거래 영구 잠금: PromotionStage에는 실거래 단계 리터럴이 존재하지 않는다.
 * - Node 24 네이티브 erasable TypeScript 호환 문법만 사용한다.
 */
import { createHash } from 'node:crypto';
import type {
  AblationReport,
  BacktestDataIntegrityVerification,
  CpcvDiagnosticReport,
  DatasetFamily,
  DatasetKind,
  EvaluationResult,
  ForwardExecutionVerification,
  GuardrailEvidence,
  LegacyExitOverlay,
  LegacyPortfolioSignalSpec,
  LegacySingleSignalSpec,
  MetricVector6,
  PromotionRejectionCode,
  PromotionStage,
  StrategyFamily,
  StrategyGenomeV1,
  WalkForwardReport,
} from '../../shared/quant/types.ts';
import type { WalkForwardConfig } from '../../shared/quant/splits.ts';

/** 허용 연구 데이터셋 식별자(화이트리스트). */
export type ResearchDatasetId = 'synthetic-regime-benchmark' | 'observed-daily-local';

export const ALLOWED_RESEARCH_DATASET_IDS: readonly ResearchDatasetId[] = [
  'synthetic-regime-benchmark',
  'observed-daily-local',
] as const;

/** 연구 라운드 실행 상태. */
export type ResearchRunState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'failed';

export const RESEARCH_RUN_STATES: readonly ResearchRunState[] = [
  'queued',
  'running',
  'paused',
  'completed',
  'cancelled',
  'failed',
] as const;

/** 연구 라운드 탐색 모드. */
export type ResearchRunMode = 'evolution' | 'guardrail_induction' | 'ablation';

export const RESEARCH_RUN_MODES: readonly ResearchRunMode[] = [
  'evolution',
  'guardrail_induction',
  'ablation',
] as const;

/** 연구 라운드 시행 예산 프리셋. */
export type ResearchBudgetPreset = 'quick' | 'standard' | 'deep';

export const RESEARCH_BUDGET_PRESETS: readonly ResearchBudgetPreset[] = [
  'quick',
  'standard',
  'deep',
] as const;

/** 예산 프리셋별 반복 횟수 매핑. */
export const BUDGET_PRESET_ITERATIONS: Readonly<Record<ResearchBudgetPreset, number>> = {
  quick: 4,
  standard: 8,
  deep: 14,
};

/** 개별 시행(trial) 상태. */
export type ResearchTrialStatus = 'registered' | 'scored' | 'failed' | 'cancelled';

/** Arena 재생 속도 모드. */
export type ArenaSpeedMode = 'realtime' | 'accelerated' | 'batch';

export const ARENA_SPEED_MODES: readonly ArenaSpeedMode[] = [
  'realtime',
  'accelerated',
  'batch',
] as const;

/** Arena 세션 상태. */
export type ArenaSessionState =
  | 'ready'
  | 'running'
  | 'paused'
  | 'completed'
  | 'halted'
  | 'cancelled';

export const ARENA_SESSION_STATES: readonly ArenaSessionState[] = [
  'ready',
  'running',
  'paused',
  'completed',
  'halted',
  'cancelled',
] as const;

/** 허용 승격 단계(실거래 단계 영구 차단). */
export const ALLOWED_PROMOTION_STAGES: readonly PromotionStage[] = [
  'research',
  'arena',
  'candidate',
  'paper_probation',
] as const;

/** HTTP 상태 코드와 기계 판독 오류 코드를 동반하는 연구 서비스 표준 예외. */
export class ResearchHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ResearchHttpError';
    this.status = status;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/**
 * Fail-Closed 위험 정지 판정기.
 * `getRiskHalted(barIndex)`가 예외 없이 엄격히 `=== false`를 반환한 경우에만 정상(`false`)으로 인정하고,
 * `true`, 예외 throw, `undefined`, `null`, 비-불리언 반환은 모두 위험 정지(`true`)로 간주한다.
 */
export function isRiskHaltedFailClosed(
  getRiskHalted: (barIndex?: number) => unknown,
  barIndex?: number,
): boolean {
  try {
    const result = barIndex === undefined ? getRiskHalted() : getRiskHalted(barIndex);
    return result !== false;
  } catch {
    return true;
  }
}

/**
 * 부팅 시 절대 503 격하 없이 즉시 throw해야 하는 보안 격리 위반 예외인지 판별한다.
 */
export function isResearchSecurityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'FORBIDDEN_SHARED_WORKSPACE_DB' || code === 'FORBIDDEN_PROMOTION_STAGE';
}

/**
 * 연구 워커와 승격 심사기가 공유하는 개발 구간 Expanding Purged WFO 기본 설정을 생성한다.
 */
export function buildResearchWfoConfig(totalDevBars: number): WalkForwardConfig {
  if (totalDevBars >= 600) {
    return {
      minTrainBars: 260,
      testBars: 100,
      stepBars: 100,
      purgeBars: 5,
      embargoBars: 5,
      holdoutBars: 0,
    };
  }
  if (totalDevBars >= 320) {
    return {
      minTrainBars: 160,
      testBars: 55,
      stepBars: 55,
      purgeBars: 5,
      embargoBars: 5,
      holdoutBars: 0,
    };
  }
  const minTrainBars = Math.max(60, Math.floor(totalDevBars * 0.5));
  const testBars = Math.max(25, Math.floor(totalDevBars * 0.2));
  return {
    minTrainBars,
    testBars,
    stepBars: testBars,
    purgeBars: 5,
    embargoBars: 5,
    holdoutBars: 0,
  };
}

/** 비용 스트레스(×1, ×2, ×3) 매트릭스 요약. */
export interface StressMatrixSummary {
  cost1xReturnPct: number;
  cost2xReturnPct: number;
  cost3xReturnPct: number;
  cost1xMaxDrawdown: number;
  cost2xMaxDrawdown: number;
  cost3xMaxDrawdown: number;
  cost1xSharpe: number;
  cost2xSharpe: number;
  cost3xSharpe: number;
  survived2x: boolean;
  survived3x: boolean;
}

/** 연구 라운드 진행률 스냅샷. */
export interface ResearchRunProgress {
  completedIterations: number;
  totalIterations: number;
  currentGenomeId: string;
  championGenomeId: string;
  championScore: number | null;
  championDeterministicHash: string | null;
  lastTrialId: string | null;
}

/** 연구 라운드 완료/진단 요약. */
export interface ResearchRunSummary {
  status: 'ok' | 'INSUFFICIENT_DATA' | 'cancelled' | 'failed';
  reasonCode?: string;
  datasetId: ResearchDatasetId;
  datasetKind: DatasetKind;
  /** 누적 시행 풀 격리용 데이터셋 패밀리. */
  datasetFamily?: DatasetFamily;
  datasetSha: string | null;
  tradingDays: number;
  trainDays: number;
  holdoutDays: number;
  completedIterations: number;
  totalIterations: number;
  championGenomeId: string;
  championHash: string;
  championScore: number | null;
  championHoldoutScore: number | null;
  nBudget: number;
  nCumulative: number;
  initialPriorTrials?: number;
  evaluationsCount?: number;
  unconstrainedWinner?: boolean;
}

/** 체크포인트에 보존되는 채점 완료 후보 메타데이터(pause/resume 중복 평가 방지용). */
export interface ScoredCandidateCheckpointEntry {
  iteration: number;
  candidateKey: string;
  trialKey: string;
  trialId: string;
  genomeId: string;
  trainScore: number;
  holdoutScore: number | null;
  deterministicScore: number;
  nBudget: number;
  nCumulative: number;
}

/** 라운드 및 내부 시행 채점마다 영속 저장되어 pause/resume 시 이어받는 결정론 체크포인트. */
export interface ResearchRunCheckpoint {
  iteration: number;
  currentGenomeId: string;
  currentChampionGenomeId: string;
  currentChampionDetScore: number;
  currentChampionCumScore: number;
  currentChampionHoldoutScore: number | null;
  unconstrainedWinnerFlag: boolean;
  triedHypotheses: string[];
  seenGenomeIds: string[];
  /** 해당 run 최초 시작 시점의 기존 누적 시행 수 오프셋(`run_id != currentRunId`). */
  initialPriorTrials?: number;
  /** 구형 체크포인트(`scoredCandidates` 미존재) 복원 시 보존되는 현재 run 기채점 수 오프셋. */
  legacyScoredOffset?: number;
  scoredCandidates?: ScoredCandidateCheckpointEntry[];
}

/** 영속화된 연구 라운드 레코드. */
export interface ResearchRunRecord {
  id: string;
  idempotencyKey: string | null;
  requestHash: string;
  state: ResearchRunState;
  revision: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  fencingToken: number;
  datasetId: ResearchDatasetId;
  datasetKind: DatasetKind;
  /** 다중검정(DSR) 누적 시행 풀(`nCumulative`) 격리용 데이터셋 패밀리. */
  datasetFamily: DatasetFamily;
  datasetSha: string | null;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  parentGenomeId: string | null;
  config: Record<string, unknown>;
  progress: ResearchRunProgress;
  checkpoint: ResearchRunCheckpoint | null;
  summary: ResearchRunSummary | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 연구 라운드 이벤트 레코드. */
export interface ResearchRunEventRecord {
  runId: string;
  seq: number;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** 개별 채점 시행에 귀속되는 불변 평가 증거 스냅샷. */
export interface ResearchTrialEvidenceSnapshot {
  datasetSha: string;
  datasetKind: DatasetKind;
  /** 누적 시행 풀 격리용 데이터셋 패밀리. */
  datasetFamily?: DatasetFamily;
  tradingDays: number;
  trainDays: number;
  holdoutDays: number;
  nBudget: number;
  nCumulative: number;
  rawCumulativeTrials?: number;
  evaluation: EvaluationResult;
  wfo: WalkForwardReport;
  stress: StressMatrixSummary;
  deterministicEvaluation?: EvaluationResult;
  holdoutEvaluation?: EvaluationResult;
  ablation?: AblationReport;
  guardrailEvidence?: GuardrailEvidence[];
  cpcv?: CpcvDiagnosticReport;
}

/** 연구 시행(trial) 원장 레코드. */
export interface ResearchTrialRecord {
  trialId: string;
  runId: string;
  trialKey?: string | null;
  /** 다중검정(DSR) 누적 시행 풀(`nCumulative`) 격리용 데이터셋 패밀리. */
  datasetFamily: DatasetFamily;
  lineageId: string;
  genomeId: string;
  parentGenomeId: string | null;
  family: StrategyFamily;
  unconstrained: boolean;
  status: ResearchTrialStatus;
  trainScore: number | null;
  holdoutScore: number | null;
  metricVector: MetricVector6 | null;
  hardGatesPassed: boolean | null;
  gateFailures: string[];
  genome: StrategyGenomeV1 | null;
  trialEvidence: ResearchTrialEvidenceSnapshot | null;
  createdAt: string;
}

/** 영속화된 게놈 및 정량 근거 레코드. */
export interface ResearchGenomeRecord {
  genomeId: string;
  parentGenomeId: string | null;
  lineageId: string;
  stage: PromotionStage;
  family: StrategyFamily;
  unconstrained: boolean;
  genome: StrategyGenomeV1;
  latestMetrics: EvaluationResult | null;
  ablation: AblationReport | null;
  guardrailEvidence: GuardrailEvidence[] | null;
  wfo: WalkForwardReport | null;
  cpcv: CpcvDiagnosticReport | null;
  stress: StressMatrixSummary | null;
  createdAt: string;
  updatedAt: string;
}

/** Arena 참가 전략 순위 항목. */
export interface ArenaStandingEntry {
  rank: number;
  genomeId: string;
  family: StrategyFamily;
  unconstrained: boolean;
  initialCapital: number;
  currentEquity: number;
  cash: number;
  positions: Record<string, number>;
  totalReturnPct: number;
  maxDrawdown: number;
  cvar95: number;
  sharpe: number;
  tradeCount: number;
  totalCost: number;
  hardGatesPassed: boolean;
  totalScore: number;
}

/** Arena 테이프 제어·체결 이벤트. */
export interface ArenaEventEntry {
  seq: number;
  type: 'ARENA_STARTED' | 'STEP_COMPLETED' | 'HALT_STOP' | 'ARENA_COMPLETED' | 'ARENA_CANCELLED';
  barIndex: number;
  date?: string | null;
  detail?: Record<string, unknown>;
  at: string;
}

/** 영속화된 Arena 세션 레코드. */
export interface ResearchArenaSessionRecord {
  id: string;
  datasetId: ResearchDatasetId;
  datasetKind: DatasetKind;
  datasetSha: string;
  speedMode: ArenaSpeedMode;
  state: ArenaSessionState;
  revision: number;
  tapeCursor: number;
  totalBars: number;
  haltedAtSeq: number | null;
  finalLedgerHash: string | null;
  genomeIds: string[];
  standings: ArenaStandingEntry[];
  telemetry: Record<string, unknown>;
  events: ArenaEventEntry[];
  createdAt: string;
  updatedAt: string;
}

/** 레거시 `/api/trading-settings/draft` 호환 읽기 전용 계약 DTO. */
export interface CompatibleContractDto {
  readOnly: true;
  projectionKind: 'single' | 'portfolio';
  code: string;
  rule: LegacySingleSignalSpec | LegacyPortfolioSignalSpec;
  overlay?: LegacyExitOverlay;
  strategyPayload: {
    name: string;
    code: string;
    fast: number;
    slow: number;
    qty: number;
    environment: 'kis-paper';
    rule: LegacySingleSignalSpec | LegacyPortfolioSignalSpec;
    overlay?: LegacyExitOverlay;
  };
  tradingSettingsDraftTemplate: {
    expectedId: null;
    terms: {
      kind: 'strategy';
      strategyId: string;
      revision: number;
      startsAt: string;
      endsAt: string;
      maxOrderAmount: number;
      maxAttempts: number;
      maxTotalAmount: number;
      sellPolicy: 'account';
    };
  };
}

/** 불변 승격 후보(Candidate) 레코드. */
export interface ResearchCandidateRecord {
  id: string;
  runId: string;
  genomeId: string;
  artifactHash: string;
  eligible: boolean;
  recommendedStage: PromotionStage;
  /** Plane P 실무장 자격 충족 여부(Stage 1 + Stage 2 모두 통과 시 true, Stage 2 미충족 시 false). */
  armingEligible?: boolean;
  /** Stage 1은 통과했으나 Plane P 실무장 전 Stage 2 전진 실체결 대조가 필요한지 여부. */
  stage2RequiredForArming?: boolean;
  /** 1단계(Plane R/A) 백테스트 데이터·기업행위·B군 마찰·Shadow 원장 무결성 검증 결과. */
  backtestDataIntegrity?: BacktestDataIntegrityVerification;
  /** 2단계(Plane P 실무장 직전) 전진 실체결 대조 검증 결과. */
  forwardExecutionVerification?: ForwardExecutionVerification;
  primaryReason: PromotionRejectionCode | null;
  reasons: PromotionRejectionCode[];
  compatibleContractDto: CompatibleContractDto | null;
  evidence: Record<string, unknown>;
  createdAt: string;
}

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const DANGEROUS_INPUT_RE = /(\.\.|[/\\]|^[a-zA-Z]+:\/\/|[;$`|&<>()\r\n\0])/;

/**
 * 경로 순회·URL·쉘 메타문자를 원천 차단하는 식별자 검증기.
 */
export function assertSafeIdentifier(raw: unknown, fieldName: string, maxLen = 120): string {
  if (typeof raw !== 'string') {
    throw new ResearchHttpError(400, 'INVALID_INPUT', `${fieldName} 필드는 문자열이어야 합니다.`);
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLen ||
    trimmed !== raw ||
    DANGEROUS_INPUT_RE.test(trimmed) ||
    !SAFE_ID_RE.test(trimmed)
  ) {
    throw new ResearchHttpError(
      400,
      'INVALID_INPUT',
      `${fieldName} 형식이 올바르지 않거나 금지된 패턴이 포함되어 있습니다.`,
    );
  }
  return trimmed;
}

/**
 * 일반 객체 여부(배열·null 제외) 판별.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 허용된 키 목록 외 알 수 없는 필드가 있으면 즉시 400 오류를 던진다.
 */
export function assertAllowedObjectKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new ResearchHttpError(
        400,
        'UNKNOWN_FIELD',
        `${context}에 허용되지 않은 필드('${key}')가 포함되어 있습니다.`,
      );
    }
  }
}

/**
 * 재귀적으로 키를 정렬한 결정론 JSON 문자열과 SHA-256 해시를 산출한다.
 */
export function canonicalJsonSha256(value: unknown): { canonical: string; sha256: string } {
  const normalize = (v: unknown): unknown => {
    if (typeof v === 'number') {
      return Object.is(v, -0) ? 0 : v;
    }
    if (v === null || typeof v !== 'object') {
      return v;
    }
    if (Array.isArray(v)) {
      return v.map((item) => normalize(item));
    }
    const rec = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] !== undefined) {
        out[k] = normalize(rec[k]);
      }
    }
    return out;
  };
  const canonical = JSON.stringify(normalize(value));
  const sha256 = createHash('sha256').update(canonical).digest('hex');
  return { canonical, sha256 };
}
