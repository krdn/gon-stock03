/**
 * 전략 스튜디오 v2 연구 백엔드(`/api/research/*`) 타입 안전 HTTP 클라이언트.
 * - 모든 POST 요청에 `X-Workbench: local`과 `Content-Type: application/json` 헤더를 포함한다.
 * - 실제 주문 API(`/api/kis/order`, `/api/kis/strategies/run`)는 일절 호출하지 않는다.
 */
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
} from '../../../shared/quant/types';
import type { AiAlphaTrack, PortfolioPolicyV1 } from '../../../shared/quant/ai-alpha/types';

/** 허용 연구 데이터셋 식별자. */
export type ResearchDatasetId = 'synthetic-regime-benchmark' | 'observed-daily-local';

/** 연구 라운드 실행 상태. */
export type ResearchRunState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'failed';

/** 연구 라운드 탐색 모드. */
export type ResearchRunMode = 'evolution' | 'guardrail_induction' | 'ablation';

/** 연구 라운드 시행 예산 프리셋. */
export type ResearchBudgetPreset = 'quick' | 'standard' | 'deep';

/** 개별 시행 상태. */
export type ResearchTrialStatus = 'registered' | 'scored' | 'failed' | 'cancelled';

/** Arena 배속 모드. */
export type ArenaSpeedMode = 'realtime' | 'accelerated' | 'batch';

/** Arena 세션 상태. */
export type ArenaSessionState =
  | 'ready'
  | 'running'
  | 'paused'
  | 'completed'
  | 'halted'
  | 'cancelled';

/** 데이터셋 충분성 진단 상태. */
export type DatasetSufficiencyStatus =
  | 'SYNTHETIC_BENCHMARK'
  | 'SUFFICIENT_FOR_PROMOTION'
  | 'INSUFFICIENT_FOR_PROMOTION'
  | 'INSUFFICIENT_DATA';

/** 데이터셋 요약 DTO (`GET /api/research/datasets`). */
export interface ResearchDatasetSummary {
  id: ResearchDatasetId;
  label: string;
  datasetKind: DatasetKind;
  available: boolean;
  promotable: boolean;
  tradingDays: number;
  assetCount: number;
  codes: string[];
  firstDate: string | null;
  lastDate: string | null;
  datasetSha: string | null;
  sufficiencyStatus: DatasetSufficiencyStatus;
}

/** 비용 스트레스(×1, ×2, ×3) 요약. */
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

/** 연구 라운드 완료·진단 요약. */
export interface ResearchRunSummary {
  status: 'ok' | 'INSUFFICIENT_DATA' | 'cancelled' | 'failed';
  reasonCode?: string;
  datasetId: ResearchDatasetId;
  datasetKind: DatasetKind;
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

/** 연구 라운드 레코드. */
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
  datasetSha: string | null;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  parentGenomeId: string | null;
  config: Record<string, unknown>;
  progress: ResearchRunProgress;
  checkpoint: Record<string, unknown> | null;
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

/** 개별 채점 시행 불변 증거 스냅샷. */
export interface ResearchTrialEvidenceSnapshot {
  datasetSha: string;
  datasetKind: DatasetKind;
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

/** 연구 시행(trial) 레코드. */
export interface ResearchTrialRecord {
  trialId: string;
  runId: string;
  trialKey?: string | null;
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

/** 영속화된 전략 게놈 레코드. */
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

/** Arena 순위표 항목. */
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

/** Arena 테이프 이벤트 항목. */
export interface ArenaEventEntry {
  seq: number;
  type: 'ARENA_STARTED' | 'STEP_COMPLETED' | 'HALT_STOP' | 'ARENA_COMPLETED' | 'ARENA_CANCELLED';
  barIndex: number;
  date?: string | null;
  detail?: Record<string, unknown>;
  at: string;
}

/** Arena 세션 레코드. */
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

/** 읽기 전용 레거시 매매 설정 호환 계약 DTO. */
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
  armingEligible?: boolean;
  stage2RequiredForArming?: boolean;
  backtestDataIntegrity?: BacktestDataIntegrityVerification;
  forwardExecutionVerification?: ForwardExecutionVerification;
  primaryReason: PromotionRejectionCode | null;
  reasons: PromotionRejectionCode[];
  compatibleContractDto: CompatibleContractDto | null;
  evidence: Record<string, unknown>;
  createdAt: string;
}

/** 로컬 `bwrap` RSI 무인 등반 회차 단계 요약. */
export interface ExternalRsiStepSummary {
  iteration: number;
  action: string;
  reasonCode: string | null;
  trainScore: number | null;
  holdoutScore: number | null;
}

/** 로컬 `bwrap` RSI 무인 등반 실행 기록. */
export interface ExternalRsiRunEntry {
  runId: string;
  status: string;
  lineageId: string | null;
  baselineTrainScore: number | null;
  bestTrainScore: number | null;
  baselineHoldoutScore: number | null;
  bestHoldoutScore: number | null;
  keptCount: number;
  revertedCount: number;
  errorCount: number;
  verified: boolean;
  createdAt: string | null;
  metricDeltas: Record<string, number>;
  steps: ExternalRsiStepSummary[];
}

/** 개요 API 집계 카운트. */
export interface ResearchOverviewCounts {
  genomes: number;
  seeds: number;
  runs: number;
  activeRuns: number;
  completedRuns: number;
  trialsCumulative: number;
  trialsCumulativeByFamily?: Record<DatasetFamily, number>;
  arenaSessions: number;
  candidates: number;
}

/** `GET /api/research/overview` 응답. */
export interface ResearchOverviewResponse {
  counts: ResearchOverviewCounts;
  nCumulative: number;
  nCumulativeByFamily?: Record<DatasetFamily, number>;
  riskHalted: boolean;
  promotionStageCeiling: 'paper_probation';
  allowedStages: PromotionStage[];
  datasets: ResearchDatasetSummary[];
  recentRuns: ResearchRunRecord[];
  topGenomes: ResearchGenomeRecord[];
}

/** `GET /api/research/ablation/:genomeId` 200 응답. */
export interface ResearchAblationResponse {
  genomeId: string;
  ablation: AblationReport;
  guardrailEvidence: GuardrailEvidence[];
}

/** Ablation 백그라운드 계산 상태. */
export type AblationJobStatus = 'idle' | 'running' | 'failed';

/**
 * `GET / POST /api/research/ablation/:genomeId` 명시적 판별 유니언 응답.
 * - `202 Accepted`를 데이터 성공(`ready`)으로 오인해 `ablation: undefined`를 반환하지 않는다.
 */
export type GenomeAblationFetchResult =
  | {
      kind: 'ready';
      data: ResearchAblationResponse;
    }
  | {
      kind: 'pending';
      genomeId: string;
      jobId: string;
      status: 'running';
    }
  | {
      kind: 'not_computed';
      genomeId: string;
      status: AblationJobStatus;
      jobId?: string;
      error?: string;
      errorCode?: string;
      message?: string;
    };

/** 연구 컬렉션별 개별 조회 오류 상태(실패를 빈 배열 0건으로 위장하지 않기 위한 분리 저장소). */
export interface ResearchSectionErrors {
  overview: string;
  datasets: string;
  genomes: string;
  runs: string;
  arenas: string;
  candidates: string;
  rsiRuns: string;
  autopilotStatus: string;
  paperFeedback: string;
}

/** 정기 자동화 리포트 실행 상태 코드. */
export type AutopilotReportStatus =
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'DRY_RUN_OK'
  | 'SKIPPED_SERVER_UNAVAILABLE'
  | 'SKIPPED_LOCK_HELD'
  | 'SKIPPED_ACTIVE_RUN_EXISTS'
  | 'SKIPPED_RISK_HALTED'
  | 'SKIPPED_OBSERVED_INSUFFICIENT'
  | 'SKIPPED_TRIAL_BUDGET_EXCEEDED'
  | 'SKIPPED_CONCURRENCY_LIMIT'
  | 'ARENA_CANCELLED'
  | 'ARENA_INCOMPLETE_STEP_LIMIT'
  | 'TIMEOUT_LEFT_RUNNING'
  | 'FAILED_CHECKPOINT_READ'
  | 'FAILED';

/** 정기 자동화 리포트 리더 상태. */
export type AutopilotStatusState = 'ok' | 'missing' | 'stale' | 'error';

/** 정기 자동화 리포트 허용 필드 DTO (`GET /api/research/autopilot-status`). */
export interface AutopilotStatusReportDto {
  schemaVersion: 'research-autopilot-report/1';
  weekKey: string;
  generatedAt: string;
  status: AutopilotReportStatus;
  summaryMessage: string;
  errorCode: string | null;
  datasetId: ResearchDatasetId | null;
  datasetReason: string | null;
  budget: 'quick' | 'standard';
  dryRun: boolean;
  exitCode: number;
  observedReadiness: {
    tradingDays: number;
    requiredForResearch: number;
    requiredForPromotion: number;
  } | null;
  actualTrialsDelta: number | null;
  nCumulativeBefore: number | null;
  nCumulativeAfter: number | null;
  step2SkippedReason: string | null;
  runIds: {
    evolution: string | null;
    guardrailInduction: string | null;
  };
  arenaId: string | null;
  arenaReused: boolean;
  finalLedgerHash: string | null;
  championSummary: {
    evolutionGenomeId: string | null;
    guardrailGenomeId: string | null;
    arenaWinnerGenomeId: string | null;
    arenaWinnerScore: number | null;
  };
  candidateRegistered: {
    id: string;
    genomeId: string;
    eligible: boolean;
    primaryReason: string | null;
    reused: boolean;
  } | null;
}

/** `GET /api/research/autopilot-status` 응답 DTO. */
export interface AutopilotStatusResponse {
  state: AutopilotStatusState;
  staleAfterDays: number;
  checkedAt: string;
  ageHours: number | null;
  reason: string | null;
  report: AutopilotStatusReportDto | null;
}

/** `/paper` 자율 모의매매 체결 피드백 응답 상태. */
export type PaperFeedbackState = 'ok' | 'empty' | 'missing' | 'error';

/** 최근 일별 마감 세션 요약 DTO. */
export interface PaperFeedbackSessionDto {
  day: string;
  completeness: 'complete' | 'partial';
  closingEquity: number | null;
  pnlAmount: number | null;
  pnlPct: number | null;
  ordersCount: number;
  filledBuyCount: number;
  filledSellCount: number;
}

/** `/paper` 실현 슬리피지 측정 상태. */
export type PaperFeedbackSlippageStatus =
  | 'MEASURED'
  | 'PARTIALLY_MEASURED'
  | 'UNAVAILABLE_NO_DECISION_REF_PRICE';

/** `/paper` 체결 피드백 집계 요약 DTO (`GET /api/research/paper-feedback`). */
export interface PaperFeedbackSummaryDto {
  claimsCount: number;
  matchedOrdersCount: number;
  filledOrdersCount: number;
  partialOrOpenOrdersCount: number;
  rejectedOrCancelledOrdersCount: number;
  totalRequestedQty: number;
  totalFilledQty: number;
  qtyFillRate: number | null;
  closeOrdersCount: number;
  closeFilledBuyCount: number;
  closeFilledSellCount: number;
  closeOrderFillRate: number | null;
  unverifiedReconcileDays: number;
  avgLimitDeviationBps: number | null;
  limitDeviationSampleCount: number;
  fillAmountCoverageRate: number | null;
  /** 터치 호가(`orderbook_ask1`/`orderbook_bid1`) 기준 거래대금 가중 평균 실현 슬리피지(bps, 양수=불리/비용, `quote_last` 제외). */
  realizedSlippageBps: number | null;
  /** 실현 슬리피지 측정 상태(전수·부분·미측정 하위호환). */
  slippageStatus: PaperFeedbackSlippageStatus;
  /** 중간가(`decisionMidPrice = (ask1+bid1)/2 > 0`) 기준 실현 슬리피지에서 B군 기대 편도 반스프레드(주식 5bps·ETF 2bps)를 차감한 무편향 편차(bps, 충격항·추정 수수료/세금 미포함). */
  bGroupFrictionComparisonBps: number | null;
  daysObserved: number;
  completeDays: number;
  partialDays: number;
  observedDailyPnlSum: number | null;
  latestClosingEquity: number | null;
  observedPeakToTroughDrawdownPct: number | null;
  sampleFirstDay: string | null;
  sampleLastDay: string | null;
  isCashFlowAdjusted: false;
  currentPositionsCount: number;
  lossLatchTriggeredDays: number;
  studioBridgedCandidatesCount: number;
  studioBridgedReflectionsCount: number;
  studioEvidenceSymbolsCount: number;
  recentEventCountsByType: Record<string, number>;
  eventsTruncatedLimit: number;
}

/** `GET /api/research/paper-feedback` 응답 DTO. */
export interface PaperFeedbackResponse {
  state: PaperFeedbackState;
  reason: string | null;
  accountCount: number;
  summary: PaperFeedbackSummaryDto | null;
  recentSessions: PaperFeedbackSessionDto[];
}

/** 연구 API 구조화 예외. */
export class ResearchApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ResearchApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** `AbortController` 취소로 발생한 `AbortError`인지 판별한다. */
export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if ('name' in err && (err as { name?: unknown }).name === 'AbortError') return true;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  return false;
}

/**
 * 연구 라운드 폴링 오류가 자동 재시도 가능한 일시 오류인지 판별한다.
 * - `AbortError` 및 `408`(Request Timeout)·`429`(Too Many Requests)를 제외한 `4xx`(예: `404 RUN_NOT_FOUND`)는 영구 오류(`false`).
 * - 네트워크 오류(`status === 0` 또는 비-`ResearchApiError`), `408`, `429`, `5xx`(`status >= 500`)는 재시도 가능(`true`).
 */
export function isRetryableResearchPollError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof ResearchApiError) {
    if (err.status === 0) return true;
    if (err.status === 408 || err.status === 429) return true;
    if (err.status >= 500) return true;
    if (err.status >= 400 && err.status < 500) return false;
    return true;
  }
  return true;
}

/** 연구 API 공통 fetch 래퍼. */
async function researchRequest<T>(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; signal?: AbortSignal } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const init: RequestInit = {
    method,
    signal: options.signal,
  };
  if (method === 'POST') {
    init.headers = {
      'Content-Type': 'application/json',
      'X-Workbench': 'local',
    };
    init.body = JSON.stringify(options.body ?? {});
  }

  let response: Response;
  try {
    response = await fetch(`/api/research${path}`, init);
  } catch (err) {
    if (options.signal?.aborted || isAbortError(err)) {
      throw err;
    }
    throw new ResearchApiError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? `네트워크 요청 실패: ${err.message}` : '연구 서버와 통신할 수 없습니다.',
    );
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = (await response.json()) as Record<string, unknown> | null;
  } catch (err) {
    if (options.signal?.aborted || isAbortError(err)) {
      throw err;
    }
    parsed = null;
  }
  if (!response.ok) {
    const code =
      parsed && typeof parsed.code === 'string'
        ? parsed.code
        : parsed && typeof parsed.errorCode === 'string'
          ? parsed.errorCode
          : `HTTP_${response.status}`;
    const message =
      parsed && typeof parsed.error === 'string'
        ? parsed.error
        : `연구 요청에 실패했습니다 (HTTP ${response.status}).`;
    throw new ResearchApiError(response.status, code, message, parsed ?? {});
  }

  return parsed as T;
}

/** 개요 스냅샷을 조회한다 (`GET /api/research/overview`). */
export function fetchResearchOverview(signal?: AbortSignal): Promise<ResearchOverviewResponse> {
  return researchRequest<ResearchOverviewResponse>('/overview', { signal });
}

/** 데이터셋 가용성 및 표본 요약을 조회한다 (`GET /api/research/datasets`). */
export async function fetchResearchDatasets(signal?: AbortSignal): Promise<ResearchDatasetSummary[]> {
  const res = await researchRequest<{ datasets: ResearchDatasetSummary[] }>('/datasets', { signal });
  return res.datasets ?? [];
}

/** 연구 라운드 목록을 조회한다 (`GET /api/research/runs`). */
export async function fetchResearchRuns(
  params: { limit?: number; state?: ResearchRunState } = {},
  signal?: AbortSignal,
): Promise<ResearchRunRecord[]> {
  const q = new URLSearchParams();
  if (params.limit !== undefined) q.set('limit', String(params.limit));
  if (params.state !== undefined) q.set('state', params.state);
  const suffix = q.toString() ? `?${q.toString()}` : '';
  const res = await researchRequest<{ runs: ResearchRunRecord[] }>(`/runs${suffix}`, { signal });
  return res.runs ?? [];
}

/** 신규 연구 라운드를 시작한다 (`POST /api/research/runs`). */
export function startResearchRun(input: {
  datasetId: ResearchDatasetId;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  parentGenomeId?: string;
  idempotencyKey?: string;
}): Promise<{ run: ResearchRunRecord; replayed: boolean }> {
  const body: Record<string, unknown> = {
    datasetId: input.datasetId,
    seed: input.seed,
    mode: input.mode,
    budgetPreset: input.budgetPreset,
  };
  if (input.parentGenomeId) body.parentGenomeId = input.parentGenomeId;
  if (input.idempotencyKey) body.idempotencyKey = input.idempotencyKey;
  return researchRequest<{ run: ResearchRunRecord; replayed: boolean }>('/runs', {
    method: 'POST',
    body,
  });
}

/** 단일 연구 라운드와 소속 시행 목록을 조회한다 (`GET /api/research/runs/:id`). */
export function fetchResearchRunDetail(
  runId: string,
  signal?: AbortSignal,
): Promise<{ run: ResearchRunRecord; trials: ResearchTrialRecord[] }> {
  return researchRequest<{ run: ResearchRunRecord; trials: ResearchTrialRecord[] }>(
    `/runs/${encodeURIComponent(runId)}`,
    { signal },
  );
}

/** 연구 라운드 이벤트 증분 스트림을 조회한다 (`GET /api/research/runs/:id/events?after=seq`). */
export function fetchResearchRunEvents(
  runId: string,
  after = 0,
  signal?: AbortSignal,
): Promise<{
  runId: string;
  state: ResearchRunState;
  revision: number;
  lastSeq: number;
  events: ResearchRunEventRecord[];
}> {
  return researchRequest(`/runs/${encodeURIComponent(runId)}/events?after=${Math.max(0, Math.floor(after))}`, {
    signal,
  });
}

/** 연구 라운드를 일시정지한다 (`POST /api/research/runs/:id/pause`). */
export function pauseResearchRun(
  runId: string,
  expectedRevision?: number,
): Promise<{ run: ResearchRunRecord }> {
  const body: Record<string, unknown> = {};
  if (expectedRevision !== undefined) body.expectedRevision = expectedRevision;
  return researchRequest<{ run: ResearchRunRecord }>(`/runs/${encodeURIComponent(runId)}/pause`, {
    method: 'POST',
    body,
  });
}

/** 일시정지된 연구 라운드를 재개한다 (`POST /api/research/runs/:id/resume`). */
export function resumeResearchRun(
  runId: string,
  expectedRevision?: number,
): Promise<{ run: ResearchRunRecord }> {
  const body: Record<string, unknown> = {};
  if (expectedRevision !== undefined) body.expectedRevision = expectedRevision;
  return researchRequest<{ run: ResearchRunRecord }>(`/runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST',
    body,
  });
}

/** 연구 라운드를 중단하고 부분 결과를 보존한다 (`POST /api/research/runs/:id/cancel`). */
export function cancelResearchRun(
  runId: string,
  expectedRevision?: number,
): Promise<{ run: ResearchRunRecord; replayed: boolean }> {
  const body: Record<string, unknown> = {};
  if (expectedRevision !== undefined) body.expectedRevision = expectedRevision;
  return researchRequest<{ run: ResearchRunRecord; replayed: boolean }>(
    `/runs/${encodeURIComponent(runId)}/cancel`,
    { method: 'POST', body },
  );
}

/** 선택 스테핑 스톤 게놈에서 자식 연구 라운드를 분기한다 (`POST /api/research/runs/:id/branch`). */
export function branchResearchRun(
  runId: string,
  input: {
    genomeId: string;
    seed?: string;
    mode?: ResearchRunMode;
    budgetPreset?: ResearchBudgetPreset;
    datasetId?: ResearchDatasetId;
    idempotencyKey?: string;
  },
): Promise<{
  run: ResearchRunRecord;
  parentGenomeId: string;
  lineageId: string;
  replayed: boolean;
}> {
  const body: Record<string, unknown> = { genomeId: input.genomeId };
  if (input.seed) body.seed = input.seed;
  if (input.mode) body.mode = input.mode;
  if (input.budgetPreset) body.budgetPreset = input.budgetPreset;
  if (input.datasetId) body.datasetId = input.datasetId;
  if (input.idempotencyKey) body.idempotencyKey = input.idempotencyKey;
  return researchRequest(`/runs/${encodeURIComponent(runId)}/branch`, {
    method: 'POST',
    body,
  });
}

/** 게놈 카탈로그를 조회한다 (`GET /api/research/genomes`). */
export async function fetchResearchGenomes(
  params: { stage?: PromotionStage; lineageId?: string; family?: StrategyFamily; limit?: number } = {},
  signal?: AbortSignal,
): Promise<ResearchGenomeRecord[]> {
  const q = new URLSearchParams();
  if (params.stage) q.set('stage', params.stage);
  if (params.lineageId) q.set('lineageId', params.lineageId);
  if (params.family) q.set('family', params.family);
  if (params.limit !== undefined) q.set('limit', String(params.limit));
  const suffix = q.toString() ? `?${q.toString()}` : '';
  const res = await researchRequest<{ genomes: ResearchGenomeRecord[] }>(`/genomes${suffix}`, { signal });
  return res.genomes ?? [];
}

/** 신규 전략·리스크 게놈을 검증·저장한다 (`POST /api/research/genomes`). */
export function saveResearchGenome(input: {
  genome: Omit<StrategyGenomeV1, 'id'>;
  parentGenomeId?: string | null;
  lineageId?: string;
}): Promise<{ genome: ResearchGenomeRecord }> {
  const body: Record<string, unknown> = { genome: input.genome };
  if (input.parentGenomeId !== undefined) body.parentGenomeId = input.parentGenomeId;
  if (input.lineageId !== undefined) body.lineageId = input.lineageId;
  return researchRequest<{ genome: ResearchGenomeRecord }>('/genomes', {
    method: 'POST',
    body,
  });
}

/** 단일 게놈과 직계 자식 게놈 목록을 조회한다 (`GET /api/research/genomes/:id`). */
export function fetchResearchGenomeDetail(
  genomeId: string,
  signal?: AbortSignal,
): Promise<{ genome: ResearchGenomeRecord; children: ResearchGenomeRecord[] }> {
  return researchRequest(`/genomes/${encodeURIComponent(genomeId)}`, { signal });
}

function parseAblationFetchResult(
  genomeId: string,
  response: Response,
  parsed: Record<string, unknown> | null,
): GenomeAblationFetchResult {
  if (response.status === 200) {
    if (
      parsed &&
      typeof parsed.genomeId === 'string' &&
      parsed.ablation &&
      typeof parsed.ablation === 'object'
    ) {
      return {
        kind: 'ready',
        data: {
          genomeId: parsed.genomeId,
          ablation: parsed.ablation as AblationReport,
          guardrailEvidence: Array.isArray(parsed.guardrailEvidence)
            ? (parsed.guardrailEvidence as GuardrailEvidence[])
            : [],
        },
      };
    }
    throw new ResearchApiError(
      500,
      'INVALID_ABLATION_RESPONSE',
      'Ablation 응답 본문에 유효한 리포트 데이터가 없습니다.',
      parsed ?? {},
    );
  }

  if (response.status === 202) {
    return {
      kind: 'pending',
      genomeId: typeof parsed?.genomeId === 'string' ? parsed.genomeId : genomeId,
      jobId: typeof parsed?.jobId === 'string' ? parsed.jobId : '',
      status: 'running',
    };
  }

  if (
    response.status === 404 &&
    (parsed?.error === 'ABLATION_NOT_COMPUTED' || parsed?.code === 'ABLATION_NOT_COMPUTED')
  ) {
    const rawStatus = parsed?.status;
    const status: AblationJobStatus =
      rawStatus === 'running' || rawStatus === 'failed' || rawStatus === 'idle'
        ? rawStatus
        : 'idle';
    const jobId = typeof parsed?.jobId === 'string' && parsed.jobId.length > 0 ? parsed.jobId : undefined;
    const errorCode = typeof parsed?.errorCode === 'string' ? parsed.errorCode : undefined;
    const message = typeof parsed?.message === 'string' ? parsed.message : undefined;
    const error = typeof parsed?.error === 'string' ? parsed.error : undefined;
    return {
      kind: 'not_computed',
      genomeId: typeof parsed?.genomeId === 'string' ? parsed.genomeId : genomeId,
      status,
      ...(jobId !== undefined ? { jobId } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(message !== undefined ? { message } : {}),
    };
  }

  const code =
    parsed && typeof parsed.code === 'string'
      ? parsed.code
      : parsed && typeof parsed.errorCode === 'string'
        ? parsed.errorCode
        : `HTTP_${response.status}`;
  const message =
    parsed && typeof parsed.message === 'string'
      ? parsed.message
      : parsed && typeof parsed.error === 'string'
        ? parsed.error
        : `Ablation 요청에 실패했습니다 (HTTP ${response.status}).`;
  throw new ResearchApiError(response.status, code, message, parsed ?? {});
}

async function requestGenomeAblationRaw(
  genomeId: string,
  method: 'GET' | 'POST',
  signal?: AbortSignal,
): Promise<GenomeAblationFetchResult> {
  const init: RequestInit = {
    method,
    signal,
  };
  if (method === 'POST') {
    init.headers = {
      'Content-Type': 'application/json',
      'X-Workbench': 'local',
    };
    init.body = '{}';
  }

  let response: Response;
  try {
    response = await fetch(`/api/research/ablation/${encodeURIComponent(genomeId)}`, init);
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw err;
    }
    throw new ResearchApiError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? `네트워크 요청 실패: ${err.message}` : '연구 서버와 통신할 수 없습니다.',
    );
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = (await response.json()) as Record<string, unknown> | null;
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw err;
    }
    parsed = null;
  }

  return parseAblationFetchResult(genomeId, response, parsed);
}

/**
 * 게놈의 U/H/E 3팔 Paired Ablation 리포트를 순수 읽기 전용으로 조회한다
 * (`GET /api/research/ablation/:genomeId`).
 */
export function fetchGenomeAblation(
  genomeId: string,
  signal?: AbortSignal,
): Promise<GenomeAblationFetchResult> {
  return requestGenomeAblationRaw(genomeId, 'GET', signal);
}

/**
 * 게놈의 U/H/E 3팔 Paired Ablation 백그라운드 계산을 명시적으로 시작한다
 * (`POST /api/research/ablation/:genomeId`, `X-Workbench: local` 포함).
 */
export function triggerGenomeAblation(
  genomeId: string,
  signal?: AbortSignal,
): Promise<GenomeAblationFetchResult> {
  return requestGenomeAblationRaw(genomeId, 'POST', signal);
}

/** Shadow Arena 세션 목록을 조회한다 (`GET /api/research/arena`). */
export async function fetchArenaSessions(
  params: { limit?: number; state?: ArenaSessionState } = {},
  signal?: AbortSignal,
): Promise<ResearchArenaSessionRecord[]> {
  const q = new URLSearchParams();
  if (params.limit !== undefined) q.set('limit', String(params.limit));
  if (params.state) q.set('state', params.state);
  const suffix = q.toString() ? `?${q.toString()}` : '';
  const res = await researchRequest<{ sessions: ResearchArenaSessionRecord[] }>(`/arena${suffix}`, {
    signal,
  });
  return res.sessions ?? [];
}

/** DEMO Shadow Arena 토너먼트를 시작한다 (`POST /api/research/arena/start`). */
export function startArenaSession(input: {
  genomeIds: string[];
  datasetId: ResearchDatasetId;
  speedMode: ArenaSpeedMode;
}): Promise<{ arena: ResearchArenaSessionRecord }> {
  return researchRequest<{ arena: ResearchArenaSessionRecord }>('/arena/start', {
    method: 'POST',
    body: {
      genomeIds: input.genomeIds,
      datasetId: input.datasetId,
      speedMode: input.speedMode,
    },
  });
}

/** Arena 테이프를 한 스텝 전진한다 (`POST /api/research/arena/:id/step`). */
export function stepArenaSession(
  arenaId: string,
  input: { bars?: number; expectedRevision?: number } = {},
): Promise<{ arena: ResearchArenaSessionRecord }> {
  const body: Record<string, unknown> = {};
  if (input.bars !== undefined) body.bars = input.bars;
  if (input.expectedRevision !== undefined) body.expectedRevision = input.expectedRevision;
  return researchRequest<{ arena: ResearchArenaSessionRecord }>(
    `/arena/${encodeURIComponent(arenaId)}/step`,
    { method: 'POST', body },
  );
}

/** Arena 세션을 중단한다 (`POST /api/research/arena/:id/cancel`). */
export function cancelArenaSession(
  arenaId: string,
  expectedRevision?: number,
): Promise<{ arena: ResearchArenaSessionRecord; replayed: boolean }> {
  const body: Record<string, unknown> = {};
  if (expectedRevision !== undefined) body.expectedRevision = expectedRevision;
  return researchRequest<{ arena: ResearchArenaSessionRecord; replayed: boolean }>(
    `/arena/${encodeURIComponent(arenaId)}/cancel`,
    { method: 'POST', body },
  );
}

/** 완료 연구 라운드에 대해 PromotionGuard 승격 후보 판정을 실행한다 (`POST /api/research/runs/:id/candidates`). */
export function evaluateRunCandidate(
  runId: string,
  genomeId?: string,
): Promise<{ candidate: ResearchCandidateRecord }> {
  const body: Record<string, unknown> = {};
  if (genomeId) body.genomeId = genomeId;
  return researchRequest<{ candidate: ResearchCandidateRecord }>(
    `/runs/${encodeURIComponent(runId)}/candidates`,
    { method: 'POST', body },
  );
}

/** 승격 후보 목록을 조회한다 (`GET /api/research/candidates`). */
export async function fetchResearchCandidates(
  params: { limit?: number; eligible?: boolean } = {},
  signal?: AbortSignal,
): Promise<ResearchCandidateRecord[]> {
  const q = new URLSearchParams();
  if (params.limit !== undefined) q.set('limit', String(params.limit));
  if (params.eligible !== undefined) q.set('eligible', String(params.eligible));
  const suffix = q.toString() ? `?${q.toString()}` : '';
  const res = await researchRequest<{ candidates: ResearchCandidateRecord[] }>(`/candidates${suffix}`, {
    signal,
  });
  return res.candidates ?? [];
}

/** 로컬 `bwrap` 커널 샌드박스 RSI 무인 등반 기록을 조회한다 (`GET /api/research/rsi-runs`). */
export async function fetchLocalRsiRuns(signal?: AbortSignal): Promise<ExternalRsiRunEntry[]> {
  const res = await researchRequest<{ runs: ExternalRsiRunEntry[] }>('/rsi-runs', { signal });
  return res.runs ?? [];
}

/** 정기 자동화 최신 리포트 상태를 온디맨드로 조회한다 (`GET /api/research/autopilot-status`). */
export function fetchAutopilotStatus(signal?: AbortSignal): Promise<AutopilotStatusResponse> {
  return researchRequest<AutopilotStatusResponse>('/autopilot-status', { signal });
}

/** `/paper` 자율 모의매매 체결 피드백을 온디맨드로 조회한다 (`GET /api/research/paper-feedback`). */
export function fetchPaperFeedback(signal?: AbortSignal): Promise<PaperFeedbackResponse> {
  return researchRequest<PaperFeedbackResponse>('/paper-feedback', { signal });
}

// ---------------------------------------------------------------------------
// AI Alpha Lab 읽기 전용 조회 API (`GET /api/research/ai-alpha/*`, PR #506)
// ---------------------------------------------------------------------------

/** AI Alpha 아티팩트 GBDT 번들 요약. */
export interface AiAlphaGbdtBundleSummary {
  readonly name: string;
  readonly kind: string;
  readonly treeCount: number;
}

/** AI Alpha 앙상블 구성 요소 가중치 요약. */
export interface AiAlphaEnsembleComponentSummary {
  readonly name: string;
  readonly weight: number;
}

/** 등록된 AI Alpha 아티팩트 메타·무결성·WFO 폴드 요약 (`server/research/ai-alpha-store.ts`). */
export interface AiAlphaArtifactMetaEntry {
  readonly fileName: string;
  readonly verified: boolean;
  readonly verificationError: string | null;
  readonly schemaVersion: string | null;
  readonly artifactId: string | null;
  readonly track: AiAlphaTrack | null;
  readonly horizonDays: number | null;
  readonly trainedThroughDate: string | null;
  readonly datasetDigest: string | null;
  readonly featureSpecVersion: string | null;
  readonly featureCount: number | null;
  readonly gbdtBundles: readonly AiAlphaGbdtBundleSummary[];
  readonly ensembleComponents: readonly AiAlphaEnsembleComponentSummary[];
  readonly portfolioPolicy: PortfolioPolicyV1 | null;
  readonly gate1Passed?: boolean | null;
  readonly oosAuditSummary: Readonly<Record<string, unknown>> | null;
  readonly wfoFolds: readonly Readonly<Record<string, unknown>>[];
  readonly weekdayDispersion: Readonly<Record<string, unknown>> | null;
  readonly cpcvPathSharpes: readonly number[];
  readonly dsrDetail: Readonly<Record<string, unknown>> | null;
}

/** `GET /api/research/ai-alpha/artifacts` 응답. */
export interface AiAlphaArtifactsView {
  readonly schemaVersion: 'ai-alpha-artifacts-view/1' | string;
  readonly available: boolean;
  readonly count: number;
  readonly truncated?: boolean;
  readonly reason?: string;
  readonly artifacts: readonly AiAlphaArtifactMetaEntry[];
}

/** Head-to-Head Arena 전략별 성과 행 (`scripts/run-ai-alpha-arena.ts`). */
export interface AiAlphaHeadToHeadMetricRow {
  readonly strategyId: string;
  readonly label: string;
  readonly category: 'benchmark' | 'human' | 'baseline' | 'ai' | string;
  readonly track: AiAlphaTrack | 'all' | string;
  readonly taxMode?: string;
  readonly costMultiplier: 1 | 2 | number;
  readonly noTradeBufferBps?: number | null;
  readonly totalReturnPct?: number;
  readonly excessTotalReturnVs069500Pct?: number;
  readonly cagrPct?: number;
  readonly sharpe?: number;
  readonly sortino?: number;
  readonly calmar?: number;
  readonly maxDrawdownPct?: number;
  readonly annualTurnoverRatio?: number;
  readonly annualTurnoverTradesPerYear?: number;
  readonly roundTripCount?: number;
  readonly maxExAnte20dAdvPct?: number;
  readonly exceeds1PctExAnte20dAdvCount?: number;
  readonly advCapTrimmedOrBlockedOrderCount?: number;
  readonly cashFloorViolations?: number;
}

/** No-Trade Buffer 민감도 진단 행 (WFO OOS 진단 전용). */
export interface AiAlphaBufferSensitivityRow {
  readonly track: AiAlphaTrack | string;
  readonly bufferBps: number;
  readonly totalReturn1xPct?: number;
  readonly cagr1xPct?: number;
  readonly sharpe1x?: number;
  readonly calmar1x?: number;
  readonly mdd1xPct?: number;
  readonly annualTurnover1xRatio?: number;
  readonly totalReturn2xPct?: number;
  readonly excess2xVs069500Pct?: number;
  readonly sharpe2x?: number;
  readonly calmar2x?: number;
}

/** 5요일/위상 오프셋 분산 요약 행. */
export interface AiAlphaPhaseDispersionRow {
  readonly strategyId: string;
  readonly label: string;
  readonly totalReturnsByOffsetPct?: readonly number[];
  readonly medianTotalReturnPct?: number;
  readonly stdTotalReturnPct?: number;
  readonly rangeTotalReturnPct?: number;
}

/** `head-to-head-latest.json` 스냅샷(서버가 정제한 JSON 객체). */
export interface AiAlphaHeadToHeadSnapshot {
  readonly schemaVersion?: string;
  readonly generatedAt?: string;
  readonly engine?: string;
  readonly evalFrom?: string;
  readonly evalTo?: string;
  readonly holdoutSealed?: boolean;
  readonly holdoutStartDate?: string;
  readonly initialCapitalWon?: number;
  readonly benchmark069500TotalReturn1xPct?: number;
  readonly benchmark069500TotalReturn2xPct?: number;
  readonly headToHead?: readonly AiAlphaHeadToHeadMetricRow[];
  readonly bufferSensitivity?: readonly AiAlphaBufferSensitivityRow[];
  readonly phaseDispersion?: readonly AiAlphaPhaseDispersionRow[];
  readonly [key: string]: unknown;
}

/** `GET /api/research/ai-alpha/head-to-head` 응답. */
export interface AiAlphaHeadToHeadView {
  readonly schemaVersion: 'ai-alpha-head-to-head-view/1' | string;
  readonly available: boolean;
  readonly reason?: string;
  readonly snapshot?: AiAlphaHeadToHeadSnapshot;
}

export {
  AI_ALPHA_LATEST_SCORES_SCHEMA_VERSION,
  AI_ALPHA_LATEST_SCORES_TRACKS,
} from './ai-alpha-helpers';
export type {
  AiAlphaLatestScoreRowTrack,
  AiAlphaLatestScoreRowV1,
  AiAlphaLatestScoresLedgerRefV1,
  AiAlphaLatestScoresSnapshotV1,
  AiAlphaLatestScoresTrack,
  AiAlphaLatestTrackSnapshotV1,
  AiAlphaLatestTrackStatus,
} from './ai-alpha-helpers';

/** `GET /api/research/ai-alpha/latest-scores` 응답. */
export interface AiAlphaLatestScoresView {
  readonly schemaVersion: 'ai-alpha-latest-scores-view/1' | string;
  readonly available: boolean;
  readonly reason?: string;
  readonly snapshot?: import('./ai-alpha-helpers').AiAlphaLatestScoresSnapshotV1 | Readonly<Record<string, unknown>>;
}

/** 등록된 AI Alpha 아티팩트 목록·무결성·OOS 요약을 조회한다 (`GET /api/research/ai-alpha/artifacts`). */
export function fetchAiAlphaArtifacts(signal?: AbortSignal): Promise<AiAlphaArtifactsView> {
  return researchRequest<AiAlphaArtifactsView>('/ai-alpha/artifacts', { signal });
}

/** 최신 Head-to-Head Arena 스냅샷을 조회한다 (`GET /api/research/ai-alpha/head-to-head`). */
export function fetchAiAlphaHeadToHead(signal?: AbortSignal): Promise<AiAlphaHeadToHeadView> {
  return researchRequest<AiAlphaHeadToHeadView>('/ai-alpha/head-to-head', { signal });
}

/** 최신 장후 기준 AI 스코어·레짐 확률 스냅샷을 조회한다 (`GET /api/research/ai-alpha/latest-scores`). */
export function fetchAiAlphaLatestScores(signal?: AbortSignal): Promise<AiAlphaLatestScoresView> {
  return researchRequest<AiAlphaLatestScoresView>('/ai-alpha/latest-scores', { signal });
}
