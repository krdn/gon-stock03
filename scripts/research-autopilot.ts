/**
 * 전략 스튜디오 정기 자동화 오케스트레이터 CLI (`scripts/research-autopilot.ts`).
 * - Plane R(오프라인 연구) + Plane A(DEMO Shadow Arena) 전용이며 실거래·KIS 주문 경로를 일절 호출하지 않는다.
 * - Node 24 네이티브 erasable TypeScript 및 `npx tsx` 양쪽 실행을 지원한다.
 * - 허용 Node 내장 모듈: `node:crypto`, `node:fs`, `node:fs/promises`, `node:net`(`createServer` 로컬 소켓 뮤텍스 전용), `node:path`, `node:url`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 기본 로컬 연구 백엔드 포트(이 포트 미만은 프론트엔드 포트 포함 전부 차단). */
const DEFAULT_RESEARCH_PORT = 4304;
const DEFAULT_BASE_URL = `http://127.0.0.1:${DEFAULT_RESEARCH_PORT}`;
const DEFAULT_TIMEOUT_MS = 2_700_000;
const MIN_RESEARCH_TRADING_DAYS = 252;
const MIN_PROMOTION_TRADING_DAYS = 756;
const STALE_CORRUPT_LOCK_GRACE_MS = 5_000;
const ARENA_STEP_SAFETY_LIMIT = 50;
const TRANSIENT_SKIP_ESCALATION_THRESHOLD_WEEKS = 3;
const MAX_OUTCOME_HISTORY_ENTRIES = 52;
const EX_TEMPFAIL = 75;
const EX_USAGE = 2;
const EX_TIMEOUT = 124;

const ALLOWED_DATASETS = ['auto', 'synthetic-regime-benchmark', 'observed-daily-local'] as const;
const ALLOWED_BUDGETS = ['quick', 'standard'] as const;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const WEEK_KEY_RE = /^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const SAFE_LOCK_BASENAME_RE = /^[A-Za-z0-9._-]+\.lock$/;
const SAFE_REPORT_BASENAME_RE = /^[A-Za-z0-9._-]+\.json$/;
const FORBIDDEN_PATH_TOKENS = ['.sqlite', '.sqlite-wal', '.sqlite-shm', '.sqlite-journal', '.db', '.env', '.git'] as const;

/** 모든 `--dry-run` 반환 경로에서 일관되게 사용하는 투명 고지 문구. */
export const DRY_RUN_READ_ONLY_NOTE =
  '클라이언트 쓰기·Ablation 요청 0건 (GET /overview·GET /datasets 조회 전용; 서버 overview가 만료 고아 lease를 자체 정리할 수 있으며, --dry-run에서는 리포트 파일을 디스크에 기록하지 않습니다)';

const BUDGET_ITERATIONS: Readonly<Record<AutopilotBudget, number>> = {
  quick: 4,
  standard: 8,
};

/** 예산 프리셋별 기본 최대 시행 상한(보수적 최악 상한 수용). */
export const AUTOPILOT_BUDGET_LIMITS: Readonly<
  Record<AutopilotBudget, { defaultMaxTrials: number; evoWorstCase: number; inductionWorstCaseMax: number }>
> = {
  quick: { defaultMaxTrials: 65, evoWorstCase: 5, inductionWorstCaseMax: 57 },
  standard: { defaultMaxTrials: 110, evoWorstCase: 9, inductionWorstCaseMax: 97 },
};

/** CLI `--help` / `-h` 사용법 안내 문구. */
export const AUTOPILOT_HELP_TEXT = [
  '전략 스튜디오 정기 자동화 오케스트레이터 CLI (Plane R + Plane A 전용)',
  '',
  '사용법:',
  '  node --no-warnings scripts/research-autopilot.ts [옵션]',
  '  npx tsx scripts/research-autopilot.ts [옵션]',
  '',
  '옵션:',
  '  --dataset <auto|synthetic-regime-benchmark|observed-daily-local>  대상 데이터셋 (기본: auto)',
  '  --budget <quick|standard>                                         탐색 예산 프리셋 (기본: quick, deep 금지)',
  '  --max-trials <양의정수>                                           허용 최대 누적 시행 증가 상한 (기본: quick=65, standard=110)',
  `  --base-url <url>                                                  로컬 연구 백엔드 URL (기본: ${DEFAULT_BASE_URL}, 루프백 http: 포트 ${DEFAULT_RESEARCH_PORT}~65535만 허용)`,
  '  --week-key <YYYY-Www>                                             주간 멱등 키 (기본: KST 현재 ISO 주차)',
  '  --report-path <path>                                              리포트 JSON 저장 경로 (.local/*.json 전용)',
  '  --lock-path <path>                                                로컬 파일 락 경로 (.local/*.lock 전용)',
  `  --timeout-ms <ms>                                                 전체 실행 제한 시간 (기본: ${DEFAULT_TIMEOUT_MS}ms = 45분)`,
  `  --dry-run                                                         ${DRY_RUN_READ_ONLY_NOTE}`,
  '  --register-candidates                                             완료 후 승격 후보 등록 opt-in (기본: 비활성)',
  '  --json                                                            기계 판독 JSON 리포트 출력',
  '  -h, --help                                                        이 도움말을 출력하고 종료 (네트워크·파일 접근 0건)',
  '',
  '종료 코드:',
  '  0    정상 완료 또는 의도된 Fail-Closed 스킵 (표본 부족/락 점유/활성 라운드/긴급정지/예산 사전 차단/도움말)',
  '  1    실행 단계 오류 또는 Arena 비정상 종료 (원자 실패 리포트 기록)',
  '  2    CLI 옵션·보안 경계 검증 실패 또는 명시적 observed 표본 부족',
  '  75   연구 백엔드 미기동 (EX_TEMPFAIL, 자동 기동 금지)',
  '  124  제한 시간 초과 (TIMEOUT_LEFT_RUNNING, 실행 중 라운드 강제 취소 금지)',
].join('\n');

export type AutopilotDatasetOption = (typeof ALLOWED_DATASETS)[number];
export type ResolvedResearchDatasetId = 'synthetic-regime-benchmark' | 'observed-daily-local';
export type AutopilotBudget = (typeof ALLOWED_BUDGETS)[number];

export type AutopilotStatus =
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

export interface AutopilotCliOptions {
  help: boolean;
  dataset: AutopilotDatasetOption;
  budget: AutopilotBudget;
  maxTrials: number;
  baseUrl: string;
  weekKey: string;
  reportPath: string;
  lockPath: string;
  timeoutMs: number;
  dryRun: boolean;
  registerCandidates: boolean;
  json: boolean;
  cwd: string;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  lockSkipMutexTimeoutMs?: number;
  readReportFile?: (filePath: string) => Promise<string>;
}

export interface ResearchDatasetDto {
  id: ResolvedResearchDatasetId;
  label: string;
  datasetKind: string;
  available: boolean;
  promotable: boolean;
  tradingDays: number;
  assetCount: number;
  datasetSha: string | null;
  sufficiencyStatus: string;
}

export interface ResearchRunDto {
  id: string;
  idempotencyKey: string | null;
  state: 'queued' | 'running' | 'paused' | 'completed' | 'cancelled' | 'failed';
  revision: number;
  datasetId: ResolvedResearchDatasetId;
  seed: string;
  mode: string;
  budgetPreset: string;
  progress: {
    completedIterations: number;
    totalIterations: number;
    championGenomeId: string;
    championScore: number | null;
    championDeterministicHash: string | null;
  };
  summary: {
    status: string;
    championGenomeId: string;
    championHash: string;
    championScore: number | null;
    championHoldoutScore: number | null;
    nCumulative: number;
  } | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchGenomeDto {
  genomeId: string;
  family: string;
  unconstrained: boolean;
  genome?: {
    risk?: {
      unconstrained?: boolean;
      rules?: unknown[];
    };
  };
  latestMetrics?: { totalScore?: number } | null;
}

export interface ResearchOverviewDto {
  counts: {
    genomes: number;
    seeds: number;
    runs: number;
    activeRuns: number;
    completedRuns: number;
    trialsCumulative: number;
    arenaSessions: number;
    candidates: number;
  };
  nCumulative: number;
  riskHalted: boolean;
  datasets: ResearchDatasetDto[];
  recentRuns: ResearchRunDto[];
  topGenomes: ResearchGenomeDto[];
}

export interface ResearchArenaDto {
  id: string;
  datasetId: ResolvedResearchDatasetId;
  state: 'ready' | 'running' | 'paused' | 'completed' | 'halted' | 'cancelled';
  revision: number;
  tapeCursor: number;
  totalBars: number;
  finalLedgerHash: string | null;
  genomeIds: string[];
  standings: Array<{
    rank: number;
    genomeId: string;
    totalScore: number;
    totalReturnPct: number;
    maxDrawdown: number;
    sharpe: number;
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchCandidateDto {
  id: string;
  runId: string;
  genomeId: string;
  eligible: boolean;
  primaryReason: string | null;
}

export interface RegisteredCandidateCheckpoint {
  runId: string;
  genomeId: string;
  candidateId: string;
  eligible: boolean;
  primaryReason: string | null;
}

export interface CampaignCheckpointRecord {
  weekKey: string;
  datasetId: ResolvedResearchDatasetId;
  arenaId: string | null;
  arenaGenomeIds: string[];
  runIds: {
    evolution: string | null;
    guardrailInduction: string | null;
  };
  registeredCandidates: RegisteredCandidateCheckpoint[];
  updatedAt: string;
}

export type AutopilotAlertTier =
  | 'normal'
  | 'tier0_dsr_hold'
  | 'tier1_transient_skip'
  | 'tier2_hard_failure';

export type AutopilotEscalationReason =
  | 'NONE'
  | 'HARD_FAILURE_IMMEDIATE'
  | 'OBSERVED_TRADING_DAYS_REGRESSION'
  | 'TRANSIENT_SKIP_STREAK_THRESHOLD'
  | 'LOCK_SKIP_STATE_CORRUPT'
  | 'LOCK_SKIP_PERSISTENCE_UNAVAILABLE'
  | 'LOCK_SKIP_STATE_UNCOMMITTED';

export interface AutopilotOutcomeHistoryEntry {
  weekKey: string;
  generatedAt: string;
  status: AutopilotStatus;
  tier: AutopilotAlertTier;
  errorCode: string | null;
  exitCode: number;
  datasetId: ResolvedResearchDatasetId | null;
  observedTradingDays: number | null;
  escalated: boolean;
  escalationSignature: string | null;
  /** 동일 주차 내 정상 완료·복구 이후 새로 발생한 장애여서 이전 주차 연속 체인을 끊어야 할 때 true */
  brokePriorStreak?: boolean;
}

export interface AutopilotAlertDecision {
  tier: AutopilotAlertTier;
  reason: AutopilotEscalationReason;
  transientThresholdWeeks: typeof TRANSIENT_SKIP_ESCALATION_THRESHOLD_WEEKS;
  consecutiveTransientSkipWeeks: number;
  consecutiveHardFailureWeeks: number;
  sameErrorStreakWeeks: number;
  maxObservedTradingDaysSeen: number;
  observedRegressionDetected: boolean;
  escalationConditionMet: boolean;
  dedupedRepeatAlert: boolean;
  shouldEscalate: boolean;
  escalationSignature: string | null;
}

export interface AutopilotReport {
  schemaVersion: 'research-autopilot-report/1';
  weekKey: string;
  generatedAt: string;
  baseUrl: string;
  datasetRequested: AutopilotDatasetOption;
  datasetId: ResolvedResearchDatasetId | null;
  datasetReason: string;
  budget: AutopilotBudget;
  maxTrials: number;
  plannedEvoWorstCase: number;
  plannedInductionWorstCase: number | null;
  plannedWorstCaseTrials: number;
  actualTrialsDelta: number | null;
  step2SkippedReason: string | null;
  dryRun: boolean;
  reportWritten: boolean;
  notes: string[];
  status: AutopilotStatus;
  detail: string;
  errorCode: string | null;
  errorMessage: string | null;
  nCumulativeBefore: number | null;
  nCumulativeAfter: number | null;
  observedReadiness: {
    tradingDays: number;
    requiredForResearch: 252;
    requiredForPromotion: 756;
  } | null;
  runIds: {
    evolution: string | null;
    guardrailInduction: string | null;
  };
  ablationCheckedGenomeIds: string[];
  arenaId: string | null;
  arenaGenomeIds: string[];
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
  registeredCandidates: RegisteredCandidateCheckpoint[];
  campaignCheckpoints: Record<string, CampaignCheckpointRecord>;
  outcomeHistory: AutopilotOutcomeHistoryEntry[];
  alertDecision: AutopilotAlertDecision;
  exitCode: number;
}

/** CLI 인자·보안 검증 예외. */
export class AutopilotCliError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode = EX_USAGE) {
    super(message);
    this.name = 'AutopilotCliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** HTTP 연구 API 예외. */
class ResearchClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly isConnectionError: boolean;

  constructor(status: number, code: string, message: string, isConnectionError = false) {
    super(message);
    this.name = 'ResearchClientError';
    this.status = status;
    this.code = code;
    this.isConnectionError = isConnectionError;
  }
}

/**
 * 1단계(`evolution`) 최악 예상 시행 수의 수학적 보수 상한을 반환한다.
 * - `iter = 0` 기준선 1건 + `BUDGET_PRESET_ITERATIONS[budget]` 회(quick=4 → 5, standard=8 → 9).
 */
export function estimateWorstCaseEvolutionTrials(budget: AutopilotBudget): number {
  return 1 + BUDGET_ITERATIONS[budget];
}

/**
 * 2단계(`guardrail_induction`) 최악 예상 시행 수의 수학적 보수 상한을 반환한다.
 * - `quick` → `k=0: 41`, `k=6: 57` / `standard` → `k=0: 81`, `k=6: 97`.
 */
export function estimateWorstCaseInductionTrials(budget: AutopilotBudget, parentRuleCount: number): number {
  const iters = BUDGET_ITERATIONS[budget];
  const k = Math.min(6, Math.max(0, Number.isFinite(parentRuleCount) ? Math.floor(parentRuleCount) : 6));
  const s1 = k >= 4 ? k : Math.min(4, k + 3);
  const loo1 = s1 <= 1 ? 0 : (s1 * (s1 + 1)) / 2 - 1;
  const iter1Max = 1 + (k > 0 ? 1 : 0) + 3 + loo1 + 1;
  const subsequentIterMax = 10;
  return 1 + iter1Max + Math.max(0, iters - 1) * subsequentIterMax;
}

/** 지정 시각(기본 현재)을 `Asia/Seoul` KST 기준 ISO 8601 주차(`YYYY-Www`)로 계산한다. */
export function computeKstIsoWeekKey(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = Number(parts.find(p => p.type === 'year')?.value ?? '2026');
  const month = Number(parts.find(p => p.type === 'month')?.value ?? '1');
  const day = Number(parts.find(p => p.type === 'day')?.value ?? '1');

  const utcDate = new Date(Date.UTC(year, month - 1, day));
  const dayNum = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNum);
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil((((utcDate.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * 연구 서버 기본 URL을 SSRF·비루프백·프론트엔드 및 하위 포트 접근으로부터 엄격 검증한다.
 * - `http:` 프로토콜과 루프백 호스트(`127.0.0.1`, `localhost`, `::1`)만 허용한다.
 * - 명시 포트 범위는 기본 연구 백엔드 포트(`4304`)~`65535`로 제한해 프론트엔드 포트 및 하위 포트를 차단한다.
 */
export function validateLoopbackResearchBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AutopilotCliError('INVALID_BASE_URL', `유효하지 않은 --base-url 형식입니다: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:') {
    throw new AutopilotCliError(
      'FORBIDDEN_PROTOCOL',
      `--base-url은 http: 프로토콜만 허용됩니다(입력: ${parsed.protocol}).`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new AutopilotCliError('FORBIDDEN_CREDENTIALS', '--base-url에 자격증명을 포함할 수 없습니다.');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new AutopilotCliError(
      'FORBIDDEN_HOST',
      `--base-url은 로컬 루프백 호스트(127.0.0.1, localhost, ::1)만 허용됩니다(입력: ${parsed.hostname}).`,
    );
  }
  if (!parsed.port || !/^\d+$/.test(parsed.port)) {
    throw new AutopilotCliError(
      'INVALID_PORT',
      `--base-url에는 명시적 루프백 포트(${DEFAULT_RESEARCH_PORT}~65535)가 필요합니다.`,
    );
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < DEFAULT_RESEARCH_PORT || port > 65535) {
    throw new AutopilotCliError(
      'FORBIDDEN_PORT',
      `프론트엔드 포트를 포함한 하위 포트는 금지됩니다(허용 연구 포트 범위: ${DEFAULT_RESEARCH_PORT}~65535, 입력: ${port}).`,
    );
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    throw new AutopilotCliError(
      'INVALID_BASE_URL_PATH',
      '--base-url에는 경로·쿼리·해시를 포함할 수 없습니다.',
    );
  }

  return `${parsed.protocol}//${parsed.hostname}:${port}`;
}

interface EndpointRule {
  method: 'GET' | 'POST';
  pattern: RegExp;
  allowLimitQuery?: boolean;
}

const ALLOWED_ENDPOINT_RULES: readonly EndpointRule[] = [
  { method: 'GET', pattern: /^\/api\/research\/overview$/ },
  { method: 'GET', pattern: /^\/api\/research\/datasets$/ },
  { method: 'GET', pattern: /^\/api\/research\/genomes$/, allowLimitQuery: true },
  { method: 'GET', pattern: /^\/api\/research\/genomes\/[A-Za-z0-9._:-]{1,120}$/ },
  { method: 'GET', pattern: /^\/api\/research\/runs$/, allowLimitQuery: true },
  { method: 'POST', pattern: /^\/api\/research\/runs$/ },
  { method: 'GET', pattern: /^\/api\/research\/runs\/[A-Za-z0-9._:-]{1,120}$/ },
  { method: 'POST', pattern: /^\/api\/research\/runs\/[A-Za-z0-9._:-]{1,120}\/branch$/ },
  { method: 'POST', pattern: /^\/api\/research\/runs\/[A-Za-z0-9._:-]{1,120}\/candidates$/ },
  { method: 'GET', pattern: /^\/api\/research\/candidates$/, allowLimitQuery: true },
  { method: 'GET', pattern: /^\/api\/research\/arena$/, allowLimitQuery: true },
  { method: 'POST', pattern: /^\/api\/research\/arena\/start$/ },
  { method: 'GET', pattern: /^\/api\/research\/arena\/[A-Za-z0-9._:-]{1,120}$/ },
  { method: 'POST', pattern: /^\/api\/research\/arena\/[A-Za-z0-9._:-]{1,120}\/step$/ },
  { method: 'GET', pattern: /^\/api\/research\/ablation\/[A-Za-z0-9._:-]{1,120}$/ },
];

/**
 * 요청 메서드와 경로가 연구 자동화 화이트리스트(`/api/research/*`)에 정확히 부합하는지 검증한다.
 */
export function assertAllowedResearchEndpoint(method: 'GET' | 'POST', pathWithQuery: string): string {
  if (!pathWithQuery.startsWith('/api/research/')) {
    throw new AutopilotCliError(
      'FORBIDDEN_ENDPOINT',
      `허용되지 않은 API 경로입니다: ${pathWithQuery}`,
    );
  }
  if (pathWithQuery.includes('..') || pathWithQuery.includes('\\') || /[\0\r\n]/.test(pathWithQuery)) {
    throw new AutopilotCliError('FORBIDDEN_ENDPOINT', `경로 순회 또는 제어 문자가 감지되었습니다: ${pathWithQuery}`);
  }

  const qIdx = pathWithQuery.indexOf('?');
  const pathname = qIdx === -1 ? pathWithQuery : pathWithQuery.slice(0, qIdx);
  const query = qIdx === -1 ? '' : pathWithQuery.slice(qIdx + 1);

  const matched = ALLOWED_ENDPOINT_RULES.find(r => r.method === method && r.pattern.test(pathname));
  if (!matched) {
    throw new AutopilotCliError(
      'FORBIDDEN_ENDPOINT',
      `허용 화이트리스트 외 요청입니다: ${method} ${pathname}`,
    );
  }

  if (query.length > 0) {
    if (!matched.allowLimitQuery || !/^limit=\d{1,3}$/.test(query)) {
      throw new AutopilotCliError(
        'FORBIDDEN_QUERY',
        `허용되지 않은 쿼리 파라미터입니다: ${method} ${pathWithQuery}`,
      );
    }
  }

  return pathWithQuery;
}

function assertSafePathSegment(value: string, label: string): string {
  if (!SAFE_ID_RE.test(value) || value.includes('..')) {
    throw new AutopilotCliError('INVALID_IDENTIFIER', `안전하지 않은 ${label} 식별자입니다: ${value}`);
  }
  return value;
}

function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 리포트(`.json`)·락(`.lock`) 파일 경로가 `<cwd>/.local/` 내부에 격리되어 있으며
 * SQLite 원장·`.env`·`.git`·심볼릭 링크·비정규 파일(디렉터리/FIFO 등)을 침범하지 않음을 검증한다.
 */
export function assertContainedLocalPath(
  rawPath: string,
  cwd: string,
  label: string,
  kind: 'lock' | 'report' = label.includes('lock') ? 'lock' : 'report',
): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new AutopilotCliError('FORBIDDEN_FILE_PATH', `${label} 경로가 유효하지 않습니다.`);
  }
  const allowedLocalDir = path.resolve(cwd, '.local');
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);

  if (!isPathInsideDir(resolved, allowedLocalDir)) {
    throw new AutopilotCliError(
      'FORBIDDEN_FILE_PATH',
      `${label} 경로는 반드시 로컬 격리 디렉터리(${allowedLocalDir}) 내부여야 합니다(입력: ${rawPath}).`,
    );
  }

  const relInsideLocal = path.relative(allowedLocalDir, resolved);
  const segments = relInsideLocal.split(path.sep);
  for (const seg of segments) {
    const low = seg.toLowerCase();
    for (const forbidden of FORBIDDEN_PATH_TOKENS) {
      if (low === forbidden || low.includes(forbidden)) {
        throw new AutopilotCliError(
          'FORBIDDEN_PROTECTED_PATH',
          `${label} 경로에 보호 대상 파일/확장자('${forbidden}')는 절대 사용할 수 없습니다: ${rawPath}`,
        );
      }
    }
  }

  const baseName = path.basename(resolved);
  if (kind === 'lock' && !SAFE_LOCK_BASENAME_RE.test(baseName)) {
    throw new AutopilotCliError(
      'INVALID_LOCK_FILENAME',
      `${label} 파일명은 반드시 .lock 확장자의 안전한 파일명이어야 합니다(입력: ${baseName}).`,
    );
  }
  if (kind === 'report' && !SAFE_REPORT_BASENAME_RE.test(baseName)) {
    throw new AutopilotCliError(
      'INVALID_REPORT_FILENAME',
      `${label} 파일명은 반드시 .json 확장자의 안전한 파일명이어야 합니다(입력: ${baseName}).`,
    );
  }

  const resolvedCwd = existsSync(cwd) ? realpathSync(cwd) : path.resolve(cwd);
  const expectedRealLocal = path.resolve(resolvedCwd, '.local');

  let cur = path.dirname(resolved);
  const chain: string[] = [];
  while (true) {
    chain.push(cur);
    if (path.resolve(cur) === allowedLocalDir || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }

  for (const dirCandidate of chain.reverse()) {
    if (existsSync(dirCandidate)) {
      const st = lstatSync(dirCandidate);
      if (st.isSymbolicLink()) {
        throw new AutopilotCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 상위 경로에 심볼릭 링크는 허용되지 않습니다: ${dirCandidate}`,
        );
      }
      if (!st.isDirectory()) {
        throw new AutopilotCliError(
          'FORBIDDEN_FILE_TYPE',
          `${label} 상위 경로가 디렉터리가 아닙니다: ${dirCandidate}`,
        );
      }
      const realDir = realpathSync(dirCandidate);
      if (realDir !== expectedRealLocal && !isPathInsideDir(realDir, expectedRealLocal)) {
        throw new AutopilotCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 실제 경로가 로컬 격리 디렉터리 외부를 가리킵니다: ${realDir}`,
        );
      }
    }
  }

  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new AutopilotCliError(
        'FORBIDDEN_SYMLINK_PATH',
        `${label} 대상 파일은 심볼릭 링크일 수 없습니다: ${resolved}`,
      );
    }
    if (!st.isFile()) {
      throw new AutopilotCliError(
        'FORBIDDEN_FILE_TYPE',
        `${label} 대상은 일반 파일이어야 합니다(디렉터리/FIFO/소켓 금지): ${resolved}`,
      );
    }
  } catch (err) {
    if (err instanceof AutopilotCliError) throw err;
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code !== 'ENOENT') throw err;
  }

  return resolved;
}

/** CLI 인자를 엄격 파싱하고 보안·예산 제약을 사전 검증한다. */
export function parseAutopilotArgs(
  argv: readonly string[],
  options: { cwd?: string; now?: Date } = {},
): AutopilotCliOptions {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const defaultReportPath = path.join(cwd, '.local', 'research-autopilot-latest.json');
  const defaultLockPath = path.join(cwd, '.local', 'research-autopilot.lock');

  if (argv.includes('--help') || argv.includes('-h')) {
    return {
      help: true,
      dataset: 'auto',
      budget: 'quick',
      maxTrials: AUTOPILOT_BUDGET_LIMITS.quick.defaultMaxTrials,
      baseUrl: DEFAULT_BASE_URL,
      weekKey: computeKstIsoWeekKey(options.now ?? new Date()),
      reportPath: defaultReportPath,
      lockPath: defaultLockPath,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      dryRun: false,
      registerCandidates: false,
      json: argv.includes('--json'),
      cwd,
    };
  }

  let dataset: AutopilotDatasetOption = 'auto';
  let budget: AutopilotBudget = 'quick';
  let maxTrialsExplicit: number | null = null;
  let baseUrlRaw = DEFAULT_BASE_URL;
  let weekKey = computeKstIsoWeekKey(options.now ?? new Date());
  let reportPathRaw = defaultReportPath;
  let lockPathRaw = defaultLockPath;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let dryRun = false;
  let registerCandidates = false;
  let json = false;

  const takeValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new AutopilotCliError('MISSING_ARG_VALUE', `${flag} 옵션의 값이 필요합니다.`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--register-candidates') {
      registerCandidates = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--dataset') {
      const val = takeValue(arg, i);
      i += 1;
      if (!(ALLOWED_DATASETS as readonly string[]).includes(val)) {
        throw new AutopilotCliError(
          'INVALID_DATASET',
          `허용되지 않은 --dataset 값입니다: ${val} (허용: ${ALLOWED_DATASETS.join(', ')})`,
        );
      }
      dataset = val as AutopilotDatasetOption;
      continue;
    }
    if (arg === '--budget') {
      const val = takeValue(arg, i);
      i += 1;
      if (val === 'deep') {
        throw new AutopilotCliError(
          'FORBIDDEN_DEEP_BUDGET',
          'DSR 예산 보호 정책에 따라 정기 자동화 CLI에서는 --budget deep을 사용할 수 없습니다(허용: quick, standard).',
        );
      }
      if (!(ALLOWED_BUDGETS as readonly string[]).includes(val)) {
        throw new AutopilotCliError(
          'INVALID_BUDGET',
          `허용되지 않은 --budget 값입니다: ${val} (허용: ${ALLOWED_BUDGETS.join(', ')})`,
        );
      }
      budget = val as AutopilotBudget;
      continue;
    }
    if (arg === '--max-trials') {
      const val = takeValue(arg, i);
      i += 1;
      if (!/^\d+$/.test(val)) {
        throw new AutopilotCliError('INVALID_MAX_TRIALS', `--max-trials는 양의 정수여야 합니다: ${val}`);
      }
      const parsedNum = Number(val);
      if (!Number.isSafeInteger(parsedNum) || parsedNum < 1) {
        throw new AutopilotCliError('INVALID_MAX_TRIALS', `--max-trials는 1 이상의 정수여야 합니다: ${val}`);
      }
      maxTrialsExplicit = parsedNum;
      continue;
    }
    if (arg === '--base-url') {
      baseUrlRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--week-key') {
      const val = takeValue(arg, i);
      i += 1;
      if (!WEEK_KEY_RE.test(val)) {
        throw new AutopilotCliError('INVALID_WEEK_KEY', `--week-key 형식은 YYYY-Www여야 합니다: ${val}`);
      }
      weekKey = val;
      continue;
    }
    if (arg === '--report-path') {
      reportPathRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--lock-path') {
      lockPathRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--timeout-ms') {
      const val = takeValue(arg, i);
      i += 1;
      if (!/^\d+$/.test(val)) {
        throw new AutopilotCliError('INVALID_TIMEOUT', `--timeout-ms는 양의 정수여야 합니다: ${val}`);
      }
      const parsedMs = Number(val);
      if (!Number.isSafeInteger(parsedMs) || parsedMs < 500) {
        throw new AutopilotCliError('INVALID_TIMEOUT', `--timeout-ms는 500 이상의 정수여야 합니다: ${val}`);
      }
      timeoutMs = parsedMs;
      continue;
    }
    throw new AutopilotCliError('UNKNOWN_ARG', `지원하지 않는 CLI 옵션입니다: ${arg}`);
  }

  const baseUrl = validateLoopbackResearchBaseUrl(baseUrlRaw);
  const preResolvedReport = path.isAbsolute(reportPathRaw) ? path.resolve(reportPathRaw) : path.resolve(cwd, reportPathRaw);
  const preResolvedLock = path.isAbsolute(lockPathRaw) ? path.resolve(lockPathRaw) : path.resolve(cwd, lockPathRaw);
  if (preResolvedReport === preResolvedLock) {
    throw new AutopilotCliError(
      'SAME_LOCK_AND_REPORT_PATH',
      '--lock-path와 --report-path는 서로 다른 파일 경로여야 합니다.',
    );
  }
  const reportPath = assertContainedLocalPath(reportPathRaw, cwd, '--report-path', 'report');
  const lockPath = assertContainedLocalPath(lockPathRaw, cwd, '--lock-path', 'lock');
  if (reportPath === lockPath) {
    throw new AutopilotCliError(
      'SAME_LOCK_AND_REPORT_PATH',
      '--lock-path와 --report-path는 서로 다른 파일 경로여야 합니다.',
    );
  }
  const maxTrials = maxTrialsExplicit ?? AUTOPILOT_BUDGET_LIMITS[budget].defaultMaxTrials;

  return {
    help: false,
    dataset,
    budget,
    maxTrials,
    baseUrl,
    weekKey,
    reportPath,
    lockPath,
    timeoutMs,
    dryRun,
    registerCandidates,
    json,
    cwd,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code === 'EPERM') return true;
    return false;
  }
}

interface LockFilePayload {
  pid: number;
  token: string;
  startedAt: string;
  expiresAt: string;
  weekKey: string;
  timeoutMs: number;
}

interface AcquiredLockHandle {
  lockPath: string;
  token: string;
  release: () => Promise<void>;
}

type LockAcquireResult =
  | { acquired: true; handle: AcquiredLockHandle }
  | { acquired: false; reason: string };

/**
 * Linux 추상 Unix 도메인 소켓(비-Linux는 `.sock` 로컬 소켓) 커널 뮤텍스를 획득한다.
 * - 숫자 TCP 포트를 일절 사용하지 않으며 문자열 소켓 경로에만 `listen(socketPath)`한다.
 * - 동일 `resolvedLockPath` 동시 경쟁 시 OS 커널이 정확히 1개 프로세스만 허용하고 나머지는 `EADDRINUSE`를 반환한다.
 */
async function acquireKernelSocketMutex(resolvedLockPath: string): Promise<{ close: () => Promise<void> } | null> {
  const hash = createHash('sha256').update(resolvedLockPath).digest('hex').slice(0, 32);
  const isLinux = process.platform === 'linux';
  const socketPath = isLinux
    ? `\0gon-stock03-research-autopilot-${hash}`
    : `${resolvedLockPath}.sock`;

  return await new Promise<{ close: () => Promise<void> } | null>((resolvePromise, rejectPromise) => {
    const srv = createServer();
    srv.unref();

    const onError = (err: NodeJS.ErrnoException) => {
      srv.removeAllListeners();
      if (err.code === 'EADDRINUSE') {
        resolvePromise(null);
        return;
      }
      rejectPromise(err);
    };

    srv.once('error', onError);
    srv.listen(socketPath, () => {
      srv.removeListener('error', onError);
      resolvePromise({
        async close() {
          await new Promise<void>(done => {
            srv.close(() => done());
          });
          if (!isLinux) {
            await unlink(socketPath).catch(() => {});
          }
        },
      });
    });
  });
}

/**
 * 커널 OS 소켓 뮤텍스로 100% 직렬화된 락 획득·stale 회수를 수행한다.
 * 1. 커널 소켓 뮤텍스를 먼저 획득한다(`EADDRINUSE` 시 디스크 `.lock` 파일에 손대지 않고 즉시 `SKIPPED_LOCK_HELD`).
 * 2. 단독 보유 상태에서 기존 `.lock` 파일의 생존 PID 여부를 확인한다(생존 PID면 절대 회수하지 않고 수동 정리 안내와 함께 즉시 스킵).
 * 3. 없거나 죽은 PID/유예 경과 손상 파일이면 단독 보유 상태에서 임시파일(`wx`+`fsync`) → `rename`으로 새 `.lock`을 게시한다.
 * 4. `release()`는 커널 뮤텍스 보유 상태에서 자기 `ino`/`token`/`pid` 일치 `.lock`을 삭제한 뒤 커널 뮤텍스를 닫는다.
 */
async function acquireLocalFileLock(
  lockPath: string,
  weekKey: string,
  timeoutMs: number,
): Promise<LockAcquireResult> {
  const lockDir = path.dirname(lockPath);
  await mkdir(lockDir, { recursive: true });

  const kernelMutex = await acquireKernelSocketMutex(lockPath);
  if (!kernelMutex) {
    return {
      acquired: false,
      reason: `로컬 자동화 커널 락(${lockPath})을 다른 활성 실행 인스턴스가 점유 중이므로 즉시 스킵합니다.`,
    };
  }

  let acquiredIno = 0;
  const token = randomUUID();
  const tmpPath = path.join(lockDir, `.research-autopilot-lock-${process.pid}-${token}.tmp`);

  try {
    // 커널 뮤텍스 단독 보유 상태에서 디스크 .lock 점검
    try {
      const existingStat = await lstat(lockPath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new AutopilotCliError(
          'FORBIDDEN_LOCK_TARGET',
          `락 경로가 일반 파일이 아니거나 심볼릭 링크입니다: ${lockPath}`,
        );
      }

      let liveHolderPid: number | null = null;
      let corruptWithinGrace = false;
      try {
        const raw = await readFile(lockPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          if (isPidAlive(parsed.pid)) {
            liveHolderPid = parsed.pid;
          }
        } else if (Date.now() - existingStat.mtimeMs <= STALE_CORRUPT_LOCK_GRACE_MS) {
          corruptWithinGrace = true;
        }
      } catch {
        if (Date.now() - existingStat.mtimeMs <= STALE_CORRUPT_LOCK_GRACE_MS) {
          corruptWithinGrace = true;
        }
      }

      if (liveHolderPid !== null) {
        await kernelMutex.close();
        return {
          acquired: false,
          reason:
            `로컬 자동화 락(${lockPath})이 생존 PID ${liveHolderPid}에 의해 점유 중이므로 스킵합니다 ` +
            `(비정상 종료 후 PID 재사용으로 오탐된 경우 프로세스를 확인한 뒤 ${lockPath} 파일을 수동 정리하세요).`,
        };
      }
      if (corruptWithinGrace) {
        await kernelMutex.close();
        return {
          acquired: false,
          reason: `로컬 자동화 락(${lockPath}) 기록이 최근 갱신 중이므로 스킵합니다.`,
        };
      }
    } catch (err) {
      if (err instanceof AutopilotCliError) throw err;
      const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
      if (code !== 'ENOENT') throw err;
    }

    // 단독 보유 상태에서 완전한 JSON 임시파일 선기입·fsync 후 원자 rename 게시
    const nowMs = Date.now();
    const payload: LockFilePayload = {
      pid: process.pid,
      token,
      startedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + timeoutMs).toISOString(),
      weekKey,
      timeoutMs,
    };

    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    const tmpStat = await lstat(tmpPath);
    acquiredIno = tmpStat.ino;
    await rename(tmpPath, lockPath);

    return {
      acquired: true,
      handle: {
        lockPath,
        token,
        async release() {
          try {
            const st = await lstat(lockPath);
            if (!st.isSymbolicLink() && st.isFile() && (acquiredIno === 0 || st.ino === acquiredIno)) {
              const raw = await readFile(lockPath, 'utf8');
              const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
              if (parsed.token === token && parsed.pid === process.pid) {
                await unlink(lockPath).catch(() => {});
              }
            }
          } catch {
            // 이미 삭제되었거나 읽기 불가한 경우 무시
          } finally {
            await kernelMutex.close();
          }
        },
      },
    };
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    await kernelMutex.close();
    throw err;
  }
}

/** 임시파일 작성 + fsync + rename으로 리포트를 원자적으로 저장한다. */
async function writeReportAtomically(reportPath: string, report: AutopilotReport): Promise<void> {
  await mkdir(path.dirname(reportPath), { recursive: true });
  const tmpPath = `${reportPath}.tmp.${process.pid}.${randomUUID()}`;
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  try {
    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, reportPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

type PreviousReportReadResult =
  | { ok: true; report: Partial<AutopilotReport> | null }
  | { ok: false; code: string; message: string };

/**
 * 기존 체크포인트 리포트 파일을 읽고 검증한다.
 * - 오직 `ENOENT`(파일 미존재)만 신규 빈 체크포인트(`report: null`)로 허용한다.
 * - 그 외 파일 읽기 오류(`EIO`, `EACCES` 등) 또는 JSON 파싱/객체 스키마 오류는 실패를 반환해 원본 덮어쓰기를 원천 차단한다.
 */
async function readPreviousReport(
  reportPath: string,
  reader: (filePath: string) => Promise<string> = p => readFile(p, 'utf8'),
): Promise<PreviousReportReadResult> {
  let raw: string;
  try {
    raw = await reader(reportPath);
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : undefined;
    if (code === 'ENOENT') {
      return { ok: true, report: null };
    }
    return {
      ok: false,
      code: typeof code === 'string' && code.length > 0 ? code : 'CHECKPOINT_READ_ERROR',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      code: 'CHECKPOINT_JSON_PARSE_ERROR',
      message: err instanceof Error ? err.message : '기존 리포트 JSON 파싱 실패',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      code: 'CHECKPOINT_INVALID_SCHEMA',
      message: '기존 체크포인트 리포트 최상위 구조가 JSON 객체가 아닙니다.',
    };
  }

  const record = parsed as Partial<AutopilotReport>;
  if (
    record.campaignCheckpoints !== undefined &&
    (record.campaignCheckpoints === null ||
      typeof record.campaignCheckpoints !== 'object' ||
      Array.isArray(record.campaignCheckpoints))
  ) {
    return {
      ok: false,
      code: 'CHECKPOINT_INVALID_SCHEMA',
      message: '기존 체크포인트 리포트의 campaignCheckpoints 필드가 올바른 객체가 아닙니다.',
    };
  }
  if (record.outcomeHistory !== undefined && !Array.isArray(record.outcomeHistory)) {
    return {
      ok: false,
      code: 'CHECKPOINT_INVALID_SCHEMA',
      message: '기존 체크포인트 리포트의 outcomeHistory 필드가 올바른 배열이 아닙니다.',
    };
  }

  return { ok: true, report: record };
}

function makeCampaignKey(weekKey: string, datasetId: ResolvedResearchDatasetId): string {
  return `${weekKey}::${datasetId}`;
}

function isResolvedDatasetId(value: unknown): value is ResolvedResearchDatasetId {
  return value === 'synthetic-regime-benchmark' || value === 'observed-daily-local';
}

const KNOWN_AUTOPILOT_STATUS_SET: ReadonlySet<string> = new Set<AutopilotStatus>([
  'IN_PROGRESS',
  'COMPLETED',
  'DRY_RUN_OK',
  'SKIPPED_SERVER_UNAVAILABLE',
  'SKIPPED_LOCK_HELD',
  'SKIPPED_ACTIVE_RUN_EXISTS',
  'SKIPPED_RISK_HALTED',
  'SKIPPED_OBSERVED_INSUFFICIENT',
  'SKIPPED_TRIAL_BUDGET_EXCEEDED',
  'SKIPPED_CONCURRENCY_LIMIT',
  'ARENA_CANCELLED',
  'ARENA_INCOMPLETE_STEP_LIMIT',
  'TIMEOUT_LEFT_RUNNING',
  'FAILED_CHECKPOINT_READ',
  'FAILED',
]);

const KNOWN_ALERT_TIER_SET: ReadonlySet<string> = new Set<AutopilotAlertTier>([
  'normal',
  'tier0_dsr_hold',
  'tier1_transient_skip',
  'tier2_hard_failure',
]);

const TIER1_TRANSIENT_SKIP_STATUS_SET: ReadonlySet<AutopilotStatus> = new Set<AutopilotStatus>([
  'SKIPPED_SERVER_UNAVAILABLE',
  'SKIPPED_LOCK_HELD',
  'SKIPPED_ACTIVE_RUN_EXISTS',
  'SKIPPED_RISK_HALTED',
  'SKIPPED_TRIAL_BUDGET_EXCEEDED',
  'SKIPPED_CONCURRENCY_LIMIT',
]);

const NON_PERSISTED_REPORT_OUTCOME_STATUS_SET: ReadonlySet<AutopilotStatus> = new Set<AutopilotStatus>([
  'IN_PROGRESS',
  'DRY_RUN_OK',
  'FAILED_CHECKPOINT_READ',
]);

function isAutopilotStatus(value: unknown): value is AutopilotStatus {
  return typeof value === 'string' && KNOWN_AUTOPILOT_STATUS_SET.has(value);
}

function isAutopilotAlertTier(value: unknown): value is AutopilotAlertTier {
  return typeof value === 'string' && KNOWN_ALERT_TIER_SET.has(value);
}

/**
 * ISO 8601 주차(`YYYY-Www`)를 Unix epoch 기준 연속 정수 주차 인덱스로 변환한다.
 * - 52주 연도(`2025-W52 -> 2026-W01`) 및 53주 연도(`2026-W53 -> 2027-W01`) 경계를 정확히 계산하며,
 *   52주 연도에 존재하지 않는 `W53`은 목요일 연도 일치 검사를 통해 `null`로 거부한다.
 */
export function parseIsoWeekEpochIndex(weekKey: string): number | null {
  const m = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(weekKey);
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1MondayMs = Date.UTC(year, 0, 4 - (jan4Day - 1));
  const mondayMs = week1MondayMs + (week - 1) * 7 * 86_400_000;
  const thursday = new Date(mondayMs);
  thursday.setUTCDate(thursday.getUTCDate() + 3);
  if (thursday.getUTCFullYear() !== year) {
    return null;
  }
  return Math.round(mondayMs / (7 * 86_400_000));
}

function sortOutcomeHistoryChronologically(
  entries: readonly AutopilotOutcomeHistoryEntry[],
): AutopilotOutcomeHistoryEntry[] {
  return [...entries].sort((a, b) => {
    const ia = parseIsoWeekEpochIndex(a.weekKey) ?? Number.MAX_SAFE_INTEGER;
    const ib = parseIsoWeekEpochIndex(b.weekKey) ?? Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return a.weekKey.localeCompare(b.weekKey);
  });
}

function sanitizeOutcomeHistoryArray(
  rawList: unknown,
  options: { allowLockHeld: boolean },
): { entries: AutopilotOutcomeHistoryEntry[]; maxObserved: number } {
  let maxObserved = 0;
  if (!Array.isArray(rawList)) {
    return { entries: [], maxObserved };
  }
  const byWeek = new Map<string, AutopilotOutcomeHistoryEntry>();
  for (const rawItem of rawList) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Partial<AutopilotOutcomeHistoryEntry>;
    if (
      typeof item.weekKey !== 'string' ||
      parseIsoWeekEpochIndex(item.weekKey) === null ||
      !isAutopilotStatus(item.status) ||
      NON_PERSISTED_REPORT_OUTCOME_STATUS_SET.has(item.status) ||
      (!options.allowLockHeld && item.status === 'SKIPPED_LOCK_HELD')
    ) {
      continue;
    }
    const exitCode =
      typeof item.exitCode === 'number' && Number.isSafeInteger(item.exitCode) ? item.exitCode : 0;
    const obsDays =
      typeof item.observedTradingDays === 'number' &&
      Number.isSafeInteger(item.observedTradingDays) &&
      item.observedTradingDays >= 0
        ? item.observedTradingDays
        : null;
    if (obsDays !== null) {
      maxObserved = Math.max(maxObserved, obsDays);
    }
    const fallbackTier = classifyBaseOutcomeTier(item.status, exitCode, 0).tier;
    const tier = isAutopilotAlertTier(item.tier) ? item.tier : fallbackTier;
    byWeek.set(item.weekKey, {
      weekKey: item.weekKey,
      generatedAt:
        typeof item.generatedAt === 'string' && item.generatedAt.length > 0
          ? item.generatedAt
          : new Date().toISOString(),
      status: item.status,
      tier,
      errorCode:
        typeof item.errorCode === 'string' && SAFE_ID_RE.test(item.errorCode)
          ? item.errorCode
          : null,
      exitCode,
      datasetId: isResolvedDatasetId(item.datasetId) ? item.datasetId : null,
      observedTradingDays: obsDays,
      escalated: Boolean(item.escalated),
      escalationSignature:
        typeof item.escalationSignature === 'string' && item.escalationSignature.length <= 200
          ? item.escalationSignature
          : null,
      ...(item.brokePriorStreak === true ? { brokePriorStreak: true } : {}),
    });
  }
  return {
    entries: sortOutcomeHistoryChronologically([...byWeek.values()]).slice(
      -MAX_OUTCOME_HISTORY_ENTRIES,
    ),
    maxObserved,
  };
}

/**
 * 소유자 `reportPath` 이력과 별도 `lockSkipStatePath` 이력을 주차별 인과 순서로 병합한다.
 * - 동일 `weekKey`에 양쪽 기록이 모두 존재하면 더 늦게 기록된(`generatedAt` 최신) 종단 결과를 채택하되,
 *   선행 소유자 실행이 정상 완료(`normal` / `tier0_dsr_hold`)된 뒤 락 스킵이 뒤따른 경우 `brokePriorStreak: true`를 보존한다.
 */
function mergeOwnerAndLockSkipHistories(
  ownerHistory: readonly AutopilotOutcomeHistoryEntry[],
  lockSkipHistory: readonly AutopilotOutcomeHistoryEntry[],
): AutopilotOutcomeHistoryEntry[] {
  const byWeek = new Map<string, AutopilotOutcomeHistoryEntry>();
  for (const entry of ownerHistory) {
    byWeek.set(entry.weekKey, { ...entry });
  }
  for (const lockEntry of lockSkipHistory) {
    const existing = byWeek.get(lockEntry.weekKey);
    if (!existing) {
      byWeek.set(lockEntry.weekKey, { ...lockEntry });
      continue;
    }
    const existingMs = Date.parse(existing.generatedAt);
    const lockMs = Date.parse(lockEntry.generatedAt);
    if (Number.isFinite(lockMs) && (!Number.isFinite(existingMs) || lockMs > existingMs)) {
      const recoveredEarlier =
        existing.tier === 'normal' || existing.tier === 'tier0_dsr_hold';
      byWeek.set(lockEntry.weekKey, {
        ...lockEntry,
        ...(recoveredEarlier || lockEntry.brokePriorStreak ? { brokePriorStreak: true } : {}),
      });
    }
  }
  return sortOutcomeHistoryChronologically([...byWeek.values()]).slice(
    -MAX_OUTCOME_HISTORY_ENTRIES,
  );
}

function classifyBaseOutcomeTier(
  status: AutopilotStatus,
  exitCode: number,
  priorMaxObservedTradingDays: number,
): { tier: AutopilotAlertTier; observedRegressionDetected: boolean } {
  if (status === 'COMPLETED' || status === 'DRY_RUN_OK' || status === 'IN_PROGRESS') {
    return { tier: 'normal', observedRegressionDetected: false };
  }
  if (status === 'SKIPPED_OBSERVED_INSUFFICIENT') {
    if (exitCode !== 0) {
      return { tier: 'tier2_hard_failure', observedRegressionDetected: false };
    }
    if (priorMaxObservedTradingDays >= MIN_RESEARCH_TRADING_DAYS) {
      return { tier: 'tier2_hard_failure', observedRegressionDetected: true };
    }
    return { tier: 'tier0_dsr_hold', observedRegressionDetected: false };
  }
  if (TIER1_TRANSIENT_SKIP_STATUS_SET.has(status)) {
    return { tier: 'tier1_transient_skip', observedRegressionDetected: false };
  }
  return { tier: 'tier2_hard_failure', observedRegressionDetected: false };
}

/**
 * 이전 리포트로부터 `outcomeHistory`와 역대 최대 관측 일봉 수(`maxObservedTradingDaysSeen`)를 복원한다.
 * - 구버전 리포트(`outcomeHistory` 미존재)도 최상위 `weekKey`·`status`·`observedReadiness`·`campaignCheckpoints`에서
 *   안전하게 초기 상태를 승격해 관측 일봉 회귀 및 연속 이력을 유실 없이 이어받는다.
 */
function extractPriorOutcomeState(
  prevReport: Partial<AutopilotReport> | null,
  checkpoints: Record<string, CampaignCheckpointRecord>,
): { history: AutopilotOutcomeHistoryEntry[]; maxObservedTradingDaysSeen: number } {
  let maxObserved = 0;
  const hasObservedCampaign = Object.values(checkpoints).some(
    (c) => c.datasetId === 'observed-daily-local',
  );
  if (hasObservedCampaign) {
    maxObserved = Math.max(maxObserved, MIN_RESEARCH_TRADING_DAYS);
  }
  if (!prevReport) {
    return { history: [], maxObservedTradingDaysSeen: maxObserved };
  }

  const prevAlertMax = prevReport.alertDecision?.maxObservedTradingDaysSeen;
  if (typeof prevAlertMax === 'number' && Number.isSafeInteger(prevAlertMax) && prevAlertMax > 0) {
    maxObserved = Math.max(maxObserved, prevAlertMax);
  }
  const prevObsDays = prevReport.observedReadiness?.tradingDays;
  if (typeof prevObsDays === 'number' && Number.isSafeInteger(prevObsDays) && prevObsDays > 0) {
    maxObserved = Math.max(maxObserved, prevObsDays);
  }

  if (Array.isArray(prevReport.outcomeHistory)) {
    const sanitized = sanitizeOutcomeHistoryArray(prevReport.outcomeHistory, {
      allowLockHeld: true,
    });
    maxObserved = Math.max(maxObserved, sanitized.maxObserved);
    return { history: sanitized.entries, maxObservedTradingDaysSeen: maxObserved };
  }

  if (
    typeof prevReport.weekKey === 'string' &&
    parseIsoWeekEpochIndex(prevReport.weekKey) !== null &&
    isAutopilotStatus(prevReport.status) &&
    !NON_PERSISTED_REPORT_OUTCOME_STATUS_SET.has(prevReport.status) &&
    prevReport.status !== 'SKIPPED_LOCK_HELD'
  ) {
    const legacyExit =
      typeof prevReport.exitCode === 'number' && Number.isSafeInteger(prevReport.exitCode)
        ? prevReport.exitCode
        : 0;
    const legacyObs =
      typeof prevObsDays === 'number' && Number.isSafeInteger(prevObsDays) && prevObsDays >= 0
        ? prevObsDays
        : null;
    const legacyTier = classifyBaseOutcomeTier(prevReport.status, legacyExit, 0).tier;
    return {
      history: [
        {
          weekKey: prevReport.weekKey,
          generatedAt:
            typeof prevReport.generatedAt === 'string' && prevReport.generatedAt.length > 0
              ? prevReport.generatedAt
              : new Date().toISOString(),
          status: prevReport.status,
          tier: legacyTier,
          errorCode:
            typeof prevReport.errorCode === 'string' && SAFE_ID_RE.test(prevReport.errorCode)
              ? prevReport.errorCode
              : null,
          exitCode: legacyExit,
          datasetId: isResolvedDatasetId(prevReport.datasetId) ? prevReport.datasetId : null,
          observedTradingDays: legacyObs,
          escalated: false,
          escalationSignature: null,
        },
      ],
      maxObservedTradingDaysSeen: maxObserved,
    };
  }

  return { history: [], maxObservedTradingDaysSeen: maxObserved };
}

const LOCK_SKIP_SIDECAR_SCHEMA_VERSION = 'research-autopilot-lock-skips/1' as const;
const STALE_FILESYSTEM_MUTEX_MAX_AGE_MS = 120_000;

interface LockSkipSidecarPayload {
  schemaVersion: typeof LOCK_SKIP_SIDECAR_SCHEMA_VERSION;
  updatedAt: string;
  outcomeHistory: AutopilotOutcomeHistoryEntry[];
}

interface FilesystemMutexPayload {
  pid: number;
  token: string;
  createdAt: string;
}

type LockSkipSidecarInspectResult =
  | { kind: 'missing'; entries: [] }
  | { kind: 'valid_sidecar'; entries: AutopilotOutcomeHistoryEntry[] }
  | { kind: 'foreign_json'; entries: [] }
  | { kind: 'corrupt'; entries: []; message: string };

function deriveLockSkipStatePath(lockPath: string, reportPath: string, cwd: string): string {
  const dir = path.dirname(lockPath);
  const stem = path.basename(lockPath, '.lock');
  const primary = path.join(dir, `${stem}.lock-skips.json`);
  const candidate =
    path.resolve(primary) === path.resolve(reportPath)
      ? path.join(dir, `${stem}.lock-skips-state.json`)
      : primary;
  return assertContainedLocalPath(candidate, cwd, 'lock-skip-state', 'report');
}

function sanitizeStrictLockSkipOnlyEntries(rawList: unknown): AutopilotOutcomeHistoryEntry[] {
  if (!Array.isArray(rawList)) {
    return [];
  }
  const filteredOnlyLockHeld = rawList.filter(
    (item) =>
      Boolean(item) &&
      typeof item === 'object' &&
      (item as { status?: unknown }).status === 'SKIPPED_LOCK_HELD',
  );
  return sanitizeOutcomeHistoryArray(filteredOnlyLockHeld, { allowLockHeld: true }).entries.map(
    (entry) => ({
      ...entry,
      status: 'SKIPPED_LOCK_HELD',
      tier: 'tier1_transient_skip',
    }),
  );
}

/**
 * [R2-M4a · R2-M4d] 락 스킵 사이드카 파일을 엄격 검증한다.
 * - `ENOENT`: `'missing'`
 * - 유효한 JSON이나 `schemaVersion !== 'research-autopilot-lock-skips/1'`(예: 다른 프로세스의 `AutopilotReport` 또는 외부 스키마):
 *   `'foreign_json'`으로 분류해 1건도 수집하지 않고 원본 파일을 절대 덮어쓰지 않는다.
 * - 손상된 JSON, 심볼릭 링크/비정규 파일, 읽기 오류, 배열이 아닌 `outcomeHistory`:
 *   `'corrupt'`로 분류해 원본 파일을 인멸 없이 보존하고 `LOCK_SKIP_STATE_CORRUPT` 경보를 유도한다.
 * - 정식 스키마 내에서도 오직 `status === 'SKIPPED_LOCK_HELD'` 항목만 허용한다.
 */
async function inspectLockSkipSidecarFile(
  lockSkipStatePath: string,
): Promise<LockSkipSidecarInspectResult> {
  let st;
  try {
    st = await lstat(lockSkipStatePath);
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : undefined;
    if (code === 'ENOENT') {
      return { kind: 'missing', entries: [] };
    }
    return {
      kind: 'corrupt',
      entries: [],
      message: err instanceof Error ? err.message : '락 스킵 사이드카 lstat 실패',
    };
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      kind: 'corrupt',
      entries: [],
      message: '락 스킵 사이드카 경로가 일반 파일이 아니거나 심볼릭 링크입니다.',
    };
  }

  let raw: string;
  try {
    raw = await readFile(lockSkipStatePath, 'utf8');
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : undefined;
    if (code === 'ENOENT') {
      return { kind: 'missing', entries: [] };
    }
    return {
      kind: 'corrupt',
      entries: [],
      message: err instanceof Error ? err.message : '락 스킵 사이드카 읽기 실패',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      kind: 'corrupt',
      entries: [],
      message: err instanceof Error ? err.message : '락 스킵 사이드카 JSON 파싱 실패',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'foreign_json', entries: [] };
  }

  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== LOCK_SKIP_SIDECAR_SCHEMA_VERSION) {
    return { kind: 'foreign_json', entries: [] };
  }
  if (!Array.isArray(record.outcomeHistory)) {
    return {
      kind: 'corrupt',
      entries: [],
      message: '락 스킵 사이드카의 outcomeHistory 필드가 배열이 아닙니다.',
    };
  }

  return {
    kind: 'valid_sidecar',
    entries: sanitizeStrictLockSkipOnlyEntries(record.outcomeHistory),
  };
}

async function writeLockSkipHistoryAtomically(
  lockSkipStatePath: string,
  entries: readonly AutopilotOutcomeHistoryEntry[],
): Promise<void> {
  await mkdir(path.dirname(lockSkipStatePath), { recursive: true });
  const tmpPath = `${lockSkipStatePath}.tmp.${process.pid}.${randomUUID()}`;
  const onlyLockSkips = sanitizeStrictLockSkipOnlyEntries(entries);
  const payload: LockSkipSidecarPayload = {
    schemaVersion: LOCK_SKIP_SIDECAR_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    outcomeHistory: sortOutcomeHistoryChronologically(onlyLockSkips).slice(
      -MAX_OUTCOME_HISTORY_ENTRIES,
    ),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, lockSkipStatePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readActiveLockStartedAt(lockPath: string): Promise<string | null> {
  try {
    const st = await lstat(lockPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return null;
    }
    const raw = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      isPidAlive(parsed.pid) &&
      typeof parsed.startedAt === 'string' &&
      parsed.startedAt.length > 0
    ) {
      return parsed.startedAt;
    }
    return null;
  } catch {
    return null;
  }
}

async function tryAcquireFilesystemMutexOnce(
  mutexPath: string,
): Promise<{ release: () => Promise<void> } | null> {
  await mkdir(path.dirname(mutexPath), { recursive: true });
  const token = randomUUID();
  const payload: FilesystemMutexPayload = {
    pid: process.pid,
    token,
    createdAt: new Date().toISOString(),
  };

  try {
    const handle = await open(mutexPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(payload)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    const createdStat = await lstat(mutexPath);
    const createdIno = createdStat.ino;
    return {
      async release() {
        try {
          const st = await lstat(mutexPath);
          if (!st.isSymbolicLink() && st.isFile() && st.ino === createdIno) {
            const raw = await readFile(mutexPath, 'utf8');
            const parsed = JSON.parse(raw) as Partial<FilesystemMutexPayload>;
            if (parsed.token === token) {
              await unlink(mutexPath).catch(() => {});
            }
          }
        } catch {
          // 이미 해제된 경우 무시
        }
      },
    };
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : undefined;
    if (code !== 'EEXIST') {
      return null;
    }

    try {
      const existingStat = await lstat(mutexPath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        return null;
      }
      const ageMs = Date.now() - existingStat.mtimeMs;
      let shouldReclaimStale = false;
      try {
        const raw = await readFile(mutexPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<FilesystemMutexPayload>;
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          if (!isPidAlive(parsed.pid) || ageMs > STALE_FILESYSTEM_MUTEX_MAX_AGE_MS) {
            shouldReclaimStale = true;
          }
        } else if (ageMs > STALE_CORRUPT_LOCK_GRACE_MS) {
          shouldReclaimStale = true;
        }
      } catch {
        if (ageMs > STALE_CORRUPT_LOCK_GRACE_MS) {
          shouldReclaimStale = true;
        }
      }

      if (shouldReclaimStale) {
        const recheck = await lstat(mutexPath);
        if (!recheck.isSymbolicLink() && recheck.isFile() && recheck.ino === existingStat.ino) {
          await unlink(mutexPath).catch(() => {});
        }
      }
    } catch {
      // 동시 해제 경합 무시
    }
    return null;
  }
}

async function withLockSkipStateMutex<T>(
  lockSkipStatePath: string,
  fn: (acquiredMutex: boolean) => Promise<T>,
  maxWaitMs = 5_000,
): Promise<T> {
  const mutexPath = `${lockSkipStatePath}.mutex`;
  const effectiveWaitMs = Math.max(20, maxWaitMs);
  const deadline = Date.now() + effectiveWaitMs;
  let mutex = await tryAcquireFilesystemMutexOnce(mutexPath);
  let attempt = 0;
  while (!mutex && Date.now() < deadline) {
    await sleepMs(10 + (attempt % 7) * 3);
    attempt += 1;
    mutex = await tryAcquireFilesystemMutexOnce(mutexPath);
  }
  if (!mutex) {
    return await fn(false);
  }
  try {
    return await fn(true);
  } finally {
    await mutex.release();
  }
}

/**
 * Tier 0(정상 DSR 보류) / Tier 1(달력 인접 연속 일시 스킵 3주 기준) / Tier 2(하드 실패·관측 회귀 최초 1회 즉시 경보) 및
 * 활성 연속 발생 단위 중복 억제(dedupe · 복구 후 재발 및 오류 종류 변경 시 즉시 재경보)를 결정론적으로 평가한다.
 */
export function evaluateAutopilotAlertDecision(params: {
  weekKey: string;
  generatedAt: string;
  status: AutopilotStatus;
  errorCode: string | null;
  exitCode: number;
  datasetId: ResolvedResearchDatasetId | null;
  observedTradingDays: number | null;
  dryRun: boolean;
  priorHistory: readonly AutopilotOutcomeHistoryEntry[];
  priorMaxObservedTradingDays: number;
  allowPersistLockHeld?: boolean;
}): {
  alertDecision: AutopilotAlertDecision;
  outcomeHistory: AutopilotOutcomeHistoryEntry[];
} {
  const {
    weekKey,
    generatedAt,
    status,
    errorCode,
    exitCode,
    datasetId,
    observedTradingDays,
    dryRun,
    priorHistory,
    priorMaxObservedTradingDays,
    allowPersistLockHeld = false,
  } = params;

  const sortedPrior = sortOutcomeHistoryChronologically(priorHistory);
  const priorOtherWeeks = sortedPrior.filter((h) => h.weekKey !== weekKey);
  const sameWeekPrior = sortedPrior.find((h) => h.weekKey === weekKey) ?? null;
  const curWeekIdx = parseIsoWeekEpochIndex(weekKey);

  // [R2-M5] 역순·비순차 --week-key 실행 시 미래 주차(entryIdx >= curWeekIdx)를 제외하고
  // 정확히 curWeekIdx - 1, curWeekIdx - 2, ... 순으로 달력 인접 과거 주차만 조회한다.
  const priorByWeekIdx = new Map<number, AutopilotOutcomeHistoryEntry>();
  for (const h of priorOtherWeeks) {
    const idx = parseIsoWeekEpochIndex(h.weekKey);
    if (idx !== null && (curWeekIdx === null || idx < curWeekIdx)) {
      priorByWeekIdx.set(idx, h);
    }
  }

  let priorMaxExcludingCurrent = priorMaxObservedTradingDays;
  for (const h of priorByWeekIdx.values()) {
    if (h.observedTradingDays !== null) {
      priorMaxExcludingCurrent = Math.max(priorMaxExcludingCurrent, h.observedTradingDays);
    }
  }
  if (sameWeekPrior?.observedTradingDays !== null && sameWeekPrior?.observedTradingDays !== undefined) {
    priorMaxExcludingCurrent = Math.max(priorMaxExcludingCurrent, sameWeekPrior.observedTradingDays);
  }
  let maxObservedTradingDaysSeen =
    observedTradingDays !== null
      ? Math.max(priorMaxExcludingCurrent, observedTradingDays)
      : priorMaxExcludingCurrent;
  for (const h of priorOtherWeeks) {
    if (h.observedTradingDays !== null) {
      maxObservedTradingDaysSeen = Math.max(maxObservedTradingDaysSeen, h.observedTradingDays);
    }
  }

  const { tier, observedRegressionDetected } = classifyBaseOutcomeTier(
    status,
    exitCode,
    priorMaxExcludingCurrent,
  );

  // 동일 주차에 이미 정상 완료(normal) 또는 정상 DSR 보류(tier0)가 기록된 뒤 새로운 스킵/실패가 발생하면 이전 주차 체인을 끊는다.
  const sameWeekRecoveryOccurred =
    sameWeekPrior !== null &&
    (sameWeekPrior.tier === 'normal' || sameWeekPrior.tier === 'tier0_dsr_hold');
  const brokePriorStreak =
    (tier === 'tier1_transient_skip' || tier === 'tier2_hard_failure') &&
    (sameWeekRecoveryOccurred || Boolean(sameWeekPrior?.brokePriorStreak));

  const countCalendarContiguousPriorWeeks = (
    predicate: (entry: AutopilotOutcomeHistoryEntry) => boolean,
  ): number => {
    if (curWeekIdx === null || brokePriorStreak) {
      return 0;
    }
    let trailing = 0;
    for (let expectedPrevIdx = curWeekIdx - 1; ; expectedPrevIdx -= 1) {
      const entry = priorByWeekIdx.get(expectedPrevIdx);
      if (!entry || !predicate(entry)) {
        break;
      }
      trailing += 1;
      if (entry.brokePriorStreak) {
        break;
      }
    }
    return trailing;
  };

  let consecutiveTransientSkipWeeks = 0;
  let consecutiveHardFailureWeeks = 0;
  let sameErrorStreakWeeks = 0;
  let reason: AutopilotEscalationReason = 'NONE';
  let escalationConditionMet = false;
  let escalationSignature: string | null = null;

  if (tier === 'tier1_transient_skip') {
    const trailing = countCalendarContiguousPriorWeeks((e) => e.tier === 'tier1_transient_skip');
    consecutiveTransientSkipWeeks = trailing + 1;
    if (consecutiveTransientSkipWeeks >= TRANSIENT_SKIP_ESCALATION_THRESHOLD_WEEKS) {
      escalationConditionMet = true;
      reason = 'TRANSIENT_SKIP_STREAK_THRESHOLD';
      escalationSignature = `tier1_transient_skip::STREAK_${TRANSIENT_SKIP_ESCALATION_THRESHOLD_WEEKS}`;
    }
  } else if (tier === 'tier2_hard_failure') {
    const trailingHard = countCalendarContiguousPriorWeeks((e) => e.tier === 'tier2_hard_failure');
    consecutiveHardFailureWeeks = trailingHard + 1;
    escalationConditionMet = true;

    if (observedRegressionDetected) {
      reason = 'OBSERVED_TRADING_DAYS_REGRESSION';
      escalationSignature = 'tier2_hard_failure::OBSERVED_TRADING_DAYS_REGRESSION';
    } else {
      reason = 'HARD_FAILURE_IMMEDIATE';
      const normCode = errorCode && SAFE_ID_RE.test(errorCode) ? errorCode : 'NO_CODE';
      escalationSignature = `tier2_hard_failure::${status}::${normCode}`;
    }

    const trailingSameSig = countCalendarContiguousPriorWeeks(
      (e) => e.escalationSignature === escalationSignature,
    );
    sameErrorStreakWeeks = trailingSameSig + 1;
  }

  const adjacentPriorWeek =
    curWeekIdx !== null ? (priorByWeekIdx.get(curWeekIdx - 1) ?? null) : null;

  let dedupedRepeatAlert = false;
  let shouldEscalate = false;
  let recordEscalated = false;

  if (!dryRun && escalationConditionMet && escalationSignature !== null) {
    const sameWeekAlreadyEscalated =
      sameWeekPrior !== null &&
      sameWeekPrior.escalated &&
      sameWeekPrior.escalationSignature === escalationSignature;
    const contiguousPriorStreakAlreadyEscalated =
      !brokePriorStreak &&
      adjacentPriorWeek !== null &&
      adjacentPriorWeek.escalated &&
      adjacentPriorWeek.escalationSignature === escalationSignature &&
      (sameWeekPrior === null || (!sameWeekPrior.escalated && sameWeekPrior.tier === tier));
    const alreadyEscalatedInSameActiveOccurrence =
      sameWeekAlreadyEscalated || contiguousPriorStreakAlreadyEscalated;

    if (alreadyEscalatedInSameActiveOccurrence) {
      dedupedRepeatAlert = true;
      shouldEscalate = false;
    } else {
      dedupedRepeatAlert = false;
      shouldEscalate = true;
    }
    recordEscalated = true;
  }

  const shouldAppendToHistory =
    !dryRun &&
    !NON_PERSISTED_REPORT_OUTCOME_STATUS_SET.has(status) &&
    (status !== 'SKIPPED_LOCK_HELD' || allowPersistLockHeld);

  let nextHistory: AutopilotOutcomeHistoryEntry[];
  if (shouldAppendToHistory) {
    const currentEntry: AutopilotOutcomeHistoryEntry = {
      weekKey,
      generatedAt,
      status,
      tier,
      errorCode: errorCode && SAFE_ID_RE.test(errorCode) ? errorCode : null,
      exitCode,
      datasetId,
      observedTradingDays,
      escalated: recordEscalated,
      escalationSignature: recordEscalated ? escalationSignature : null,
      ...(brokePriorStreak ? { brokePriorStreak: true } : {}),
    };
    nextHistory = sortOutcomeHistoryChronologically([...priorOtherWeeks, currentEntry]).slice(
      -MAX_OUTCOME_HISTORY_ENTRIES,
    );
  } else {
    nextHistory = [...sortedPrior].slice(-MAX_OUTCOME_HISTORY_ENTRIES);
  }

  return {
    alertDecision: {
      tier,
      reason,
      transientThresholdWeeks: TRANSIENT_SKIP_ESCALATION_THRESHOLD_WEEKS,
      consecutiveTransientSkipWeeks,
      consecutiveHardFailureWeeks,
      sameErrorStreakWeeks,
      maxObservedTradingDaysSeen,
      observedRegressionDetected,
      escalationConditionMet,
      dedupedRepeatAlert,
      shouldEscalate,
      escalationSignature,
    },
    outcomeHistory: nextHistory,
  };
}

function sanitizeRegisteredCandidates(raw: unknown): RegisteredCandidateCheckpoint[] {
  if (!Array.isArray(raw)) return [];
  const out: RegisteredCandidateCheckpoint[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<RegisteredCandidateCheckpoint>;
    if (typeof rec.runId !== 'string' || typeof rec.genomeId !== 'string' || typeof rec.candidateId !== 'string') {
      continue;
    }
    const key = `${rec.runId}::${rec.genomeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      runId: rec.runId,
      genomeId: rec.genomeId,
      candidateId: rec.candidateId,
      eligible: Boolean(rec.eligible),
      primaryReason: typeof rec.primaryReason === 'string' ? rec.primaryReason : null,
    });
  }
  return out;
}

function mergeRegisteredCandidates(
  existing: readonly RegisteredCandidateCheckpoint[],
  incoming: readonly RegisteredCandidateCheckpoint[],
): RegisteredCandidateCheckpoint[] {
  return sanitizeRegisteredCandidates([...existing, ...incoming]);
}

/**
 * 기존 리포트에서 `campaignCheckpoints` 맵을 추출하고, 구버전 단일 최상위 필드도 자동 승격 병합한다.
 */
function extractCampaignCheckpoints(
  prevReport: Partial<AutopilotReport> | null,
): Record<string, CampaignCheckpointRecord> {
  const map: Record<string, CampaignCheckpointRecord> = {};
  if (!prevReport) return map;

  if (prevReport.campaignCheckpoints && typeof prevReport.campaignCheckpoints === 'object') {
    for (const [key, rawEntry] of Object.entries(prevReport.campaignCheckpoints)) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const entry = rawEntry as Partial<CampaignCheckpointRecord>;
      if (typeof entry.weekKey !== 'string' || !isResolvedDatasetId(entry.datasetId)) continue;
      const normalizedKey = makeCampaignKey(entry.weekKey, entry.datasetId);
      const targetKey = key === normalizedKey ? key : normalizedKey;
      map[targetKey] = {
        weekKey: entry.weekKey,
        datasetId: entry.datasetId,
        arenaId: typeof entry.arenaId === 'string' && SAFE_ID_RE.test(entry.arenaId) ? entry.arenaId : null,
        arenaGenomeIds: Array.isArray(entry.arenaGenomeIds)
          ? entry.arenaGenomeIds.filter((g): g is string => typeof g === 'string' && g.length > 0)
          : [],
        runIds: {
          evolution: typeof entry.runIds?.evolution === 'string' ? entry.runIds.evolution : null,
          guardrailInduction:
            typeof entry.runIds?.guardrailInduction === 'string' ? entry.runIds.guardrailInduction : null,
        },
        registeredCandidates: sanitizeRegisteredCandidates(entry.registeredCandidates),
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
      };
    }
  }

  // 구버전 단일 최상위 필드(weekKey/datasetId/arenaId/registeredCandidates) 자동 승격
  if (typeof prevReport.weekKey === 'string' && isResolvedDatasetId(prevReport.datasetId)) {
    const legacyKey = makeCampaignKey(prevReport.weekKey, prevReport.datasetId);
    const legacyArenaId =
      typeof prevReport.arenaId === 'string' && SAFE_ID_RE.test(prevReport.arenaId) ? prevReport.arenaId : null;
    const legacyArenaGenomes = Array.isArray(prevReport.arenaGenomeIds)
      ? prevReport.arenaGenomeIds.filter((g): g is string => typeof g === 'string' && g.length > 0)
      : [];
    const legacyCands = sanitizeRegisteredCandidates(prevReport.registeredCandidates);
    const legacyEvo = typeof prevReport.runIds?.evolution === 'string' ? prevReport.runIds.evolution : null;
    const legacyGi =
      typeof prevReport.runIds?.guardrailInduction === 'string' ? prevReport.runIds.guardrailInduction : null;

    if (legacyArenaId || legacyCands.length > 0 || legacyEvo || legacyGi) {
      const cur = map[legacyKey];
      map[legacyKey] = {
        weekKey: prevReport.weekKey,
        datasetId: prevReport.datasetId,
        arenaId: cur?.arenaId ?? legacyArenaId,
        arenaGenomeIds: cur && cur.arenaGenomeIds.length > 0 ? cur.arenaGenomeIds : legacyArenaGenomes,
        runIds: {
          evolution: cur?.runIds.evolution ?? legacyEvo,
          guardrailInduction: cur?.runIds.guardrailInduction ?? legacyGi,
        },
        registeredCandidates: mergeRegisteredCandidates(cur?.registeredCandidates ?? [], legacyCands),
        updatedAt: cur?.updatedAt ?? (typeof prevReport.generatedAt === 'string' ? prevReport.generatedAt : new Date().toISOString()),
      };
    }
  }

  return map;
}

function isConnectionFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; name?: string; message?: string; cause?: { code?: string } };
  const code = e.code ?? e.cause?.code ?? '';
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENOTFOUND' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_SOCKET'
  ) {
    return true;
  }
  const msg = String(e.message ?? '');
  return /ECONNREFUSED|fetch failed|connect ECONN/i.test(msg);
}

/**
 * 연구 자동화 전용 단일 검증 HTTP 호출 함수(파일 전체에서 유일한 `fetch` 호출 지점).
 * - 루프백 `baseUrl`, `/api/research/*` 화이트리스트, `redirect: 'error'`, 타임아웃, POST 헤더를 강제한다.
 */
async function researchRequest<T>(
  baseUrl: string,
  method: 'GET' | 'POST',
  pathWithQuery: string,
  options: { body?: Record<string, unknown>; requestTimeoutMs?: number } = {},
): Promise<{ status: number; data: T }> {
  const safeBaseUrl = validateLoopbackResearchBaseUrl(baseUrl);
  const safePath = assertAllowedResearchEndpoint(method, pathWithQuery);
  const fullUrl = `${safeBaseUrl}${safePath}`;
  const requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 30_000);
  const headers: Record<string, string> = {};
  let encodedBody: string | undefined;

  if (method === 'POST') {
    headers['X-Workbench'] = 'local';
    headers['Content-Type'] = 'application/json';
    encodedBody = JSON.stringify(options.body ?? {});
  }

  let response: Response;
  try {
    response = await fetch(fullUrl, {
      method,
      headers,
      body: encodedBody,
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch (err) {
    if (isConnectionFailure(err)) {
      throw new ResearchClientError(
        0,
        'SERVER_UNAVAILABLE',
        `연구 서버(${safeBaseUrl})에 연결할 수 없습니다.`,
        true,
      );
    }
    throw new ResearchClientError(
      0,
      'REQUEST_FAILED',
      err instanceof Error ? err.message : '연구 요청 실행 중 오류가 발생했습니다.',
      false,
    );
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = (await response.json()) as Record<string, unknown>;
  } catch {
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
        : `연구 API 오류 (HTTP ${response.status})`;
    throw new ResearchClientError(response.status, code, message, false);
  }

  return { status: response.status, data: parsed as T };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

function sortedGenomeSignature(genomeIds: readonly string[]): string {
  return [...genomeIds].sort().join(',');
}

function selectArenaParticipants(
  preferredIds: readonly string[],
  catalog: readonly ResearchGenomeDto[],
  maxParticipants = 6,
): string[] {
  const picked: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | null | undefined) => {
    if (!id || seen.has(id) || picked.length >= maxParticipants) return;
    seen.add(id);
    picked.push(id);
  };

  for (const id of preferredIds) {
    add(id);
  }
  const sortedCatalog = [...catalog].sort((a, b) => {
    const sa = a.latestMetrics?.totalScore ?? Number.NEGATIVE_INFINITY;
    const sb = b.latestMetrics?.totalScore ?? Number.NEGATIVE_INFINITY;
    if (sb !== sa) return sb - sa;
    return a.genomeId.localeCompare(b.genomeId);
  });
  for (const g of sortedCatalog) {
    add(g.genomeId);
  }
  return picked;
}

/**
 * 정기 자동화 오케스트레이터 핵심 실행 함수(CLI 및 통합 테스트 공용).
 */
export async function runResearchAutopilot(opts: AutopilotCliOptions): Promise<AutopilotReport> {
  const baseUrl = validateLoopbackResearchBaseUrl(opts.baseUrl);
  const reportPath = assertContainedLocalPath(opts.reportPath, opts.cwd, '--report-path', 'report');
  const lockPath = assertContainedLocalPath(opts.lockPath, opts.cwd, '--lock-path', 'lock');
  if (reportPath === lockPath) {
    throw new AutopilotCliError(
      'SAME_LOCK_AND_REPORT_PATH',
      '--lock-path와 --report-path는 서로 다른 파일 경로여야 합니다.',
    );
  }

  const plannedEvoWorstCase = estimateWorstCaseEvolutionTrials(opts.budget);
  const defaultInductionMax = estimateWorstCaseInductionTrials(opts.budget, 6);
  const pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 500);
  const reqTimeoutMs = opts.requestTimeoutMs ?? Math.min(30_000, opts.timeoutMs);
  const deadlineAt = Date.now() + opts.timeoutMs;

  const callApi = <T>(method: 'GET' | 'POST', apiPath: string, body?: Record<string, unknown>) =>
    researchRequest<T>(baseUrl, method, apiPath, { body, requestTimeoutMs: reqTimeoutMs });

  let selectedDatasetId: ResolvedResearchDatasetId | null = null;
  let datasetReason = '';
  let nCumulativeBefore: number | null = null;
  let observedReadiness: AutopilotReport['observedReadiness'] = null;
  let plannedInductionWorstCase: number | null = defaultInductionMax;
  let step2SkippedReason: string | null = null;
  const runIds: { evolution: string | null; guardrailInduction: string | null } = {
    evolution: null,
    guardrailInduction: null,
  };
  const ablationCheckedGenomeIds: string[] = [];
  let trackedArenaId: string | null = null;
  let trackedArenaGenomeIds: string[] = [];
  let trackedArenaReused = false;
  let trackedFinalLedgerHash: string | null = null;
  let step1ChampionId: string | null = null;
  let step2ChampionId: string | null = null;
  let arenaWinnerGenomeId: string | null = null;
  let arenaWinnerScore: number | null = null;
  let candidateRegistered: AutopilotReport['candidateRegistered'] = null;
  let trackedRegisteredCandidates: RegisteredCandidateCheckpoint[] = [];
  let persistedCampaignCheckpoints: Record<string, CampaignCheckpointRecord> = {};
  let baseReportOutcomeHistory: AutopilotOutcomeHistoryEntry[] = [];
  let baseReportMaxObservedDays = 0;
  let persistedOutcomeHistory: AutopilotOutcomeHistoryEntry[] = [];
  let persistedMaxObservedDays = 0;

  const getCurrentCampaignKey = (): string | null =>
    selectedDatasetId ? makeCampaignKey(opts.weekKey, selectedDatasetId) : null;

  const getActiveCampaignCheckpoint = (): CampaignCheckpointRecord | null => {
    const key = getCurrentCampaignKey();
    return key ? (persistedCampaignCheckpoints[key] ?? null) : null;
  };

  const buildMergedCampaignCheckpoints = (): Record<string, CampaignCheckpointRecord> => {
    const out: Record<string, CampaignCheckpointRecord> = {};
    for (const [k, v] of Object.entries(persistedCampaignCheckpoints)) {
      out[k] = {
        ...v,
        arenaGenomeIds: [...v.arenaGenomeIds],
        runIds: { ...v.runIds },
        registeredCandidates: [...v.registeredCandidates],
      };
    }
    const key = getCurrentCampaignKey();
    if (key && selectedDatasetId) {
      const existing = out[key];
      const mergedArenaId = trackedArenaId ?? existing?.arenaId ?? null;
      const mergedArenaGenomes =
        trackedArenaGenomeIds.length > 0 ? [...trackedArenaGenomeIds] : [...(existing?.arenaGenomeIds ?? [])];
      const mergedEvo = runIds.evolution ?? existing?.runIds.evolution ?? null;
      const mergedGi = runIds.guardrailInduction ?? existing?.runIds.guardrailInduction ?? null;
      const mergedCands = mergeRegisteredCandidates(existing?.registeredCandidates ?? [], trackedRegisteredCandidates);
      if (mergedArenaId || mergedEvo || mergedGi || mergedCands.length > 0 || existing) {
        out[key] = {
          weekKey: opts.weekKey,
          datasetId: selectedDatasetId,
          arenaId: mergedArenaId,
          arenaGenomeIds: mergedArenaGenomes,
          runIds: { evolution: mergedEvo, guardrailInduction: mergedGi },
          registeredCandidates: mergedCands,
          updatedAt: new Date().toISOString(),
        };
      }
    }
    return out;
  };

  const buildReport = (
    overrides: Partial<AutopilotReport> & { status: AutopilotStatus; detail: string; exitCode: number },
  ): AutopilotReport => {
    const nAfter = overrides.nCumulativeAfter !== undefined ? overrides.nCumulativeAfter : null;
    const nBefore = overrides.nCumulativeBefore !== undefined ? overrides.nCumulativeBefore : nCumulativeBefore;
    const actualTrialsDelta =
      nBefore !== null && nAfter !== null ? Math.max(0, nAfter - nBefore) : null;
    const effectiveInduction =
      overrides.plannedInductionWorstCase !== undefined
        ? overrides.plannedInductionWorstCase
        : plannedInductionWorstCase;
    const plannedWorstCaseTrials =
      plannedEvoWorstCase + (step2SkippedReason ? 0 : (effectiveInduction ?? 0));

    const extraNotes = Array.isArray(overrides.notes) ? overrides.notes : [];
    const notes = opts.dryRun
      ? Array.from(new Set([DRY_RUN_READ_ONLY_NOTE, ...extraNotes]))
      : [...extraNotes];

    const detail =
      opts.dryRun && !overrides.detail.includes(DRY_RUN_READ_ONLY_NOTE)
        ? `${overrides.detail} · ${DRY_RUN_READ_ONLY_NOTE}`
        : overrides.detail;

    const mergedCheckpoints = buildMergedCampaignCheckpoints();
    const activeCkpt = getCurrentCampaignKey() ? mergedCheckpoints[getCurrentCampaignKey()!] ?? null : null;
    const effectiveArenaId = trackedArenaId ?? activeCkpt?.arenaId ?? null;
    const effectiveArenaGenomes =
      trackedArenaGenomeIds.length > 0 ? [...trackedArenaGenomeIds] : [...(activeCkpt?.arenaGenomeIds ?? [])];
    const effectiveRegCands = activeCkpt
      ? [...activeCkpt.registeredCandidates]
      : [...trackedRegisteredCandidates];
    const generatedAt = overrides.generatedAt ?? new Date().toISOString();
    const effectiveErrorCode = overrides.errorCode !== undefined ? overrides.errorCode : null;
    const effectiveObservedReadiness =
      overrides.observedReadiness !== undefined ? overrides.observedReadiness : observedReadiness;
    const effectiveDatasetId =
      overrides.datasetId !== undefined ? overrides.datasetId : selectedDatasetId;

    const { alertDecision, outcomeHistory } = evaluateAutopilotAlertDecision({
      weekKey: opts.weekKey,
      generatedAt,
      status: overrides.status,
      errorCode: effectiveErrorCode,
      exitCode: overrides.exitCode,
      datasetId: effectiveDatasetId,
      observedTradingDays: effectiveObservedReadiness?.tradingDays ?? null,
      dryRun: opts.dryRun,
      priorHistory: persistedOutcomeHistory,
      priorMaxObservedTradingDays: persistedMaxObservedDays,
      allowPersistLockHeld: overrides.status === 'SKIPPED_LOCK_HELD',
    });

    return {
      schemaVersion: 'research-autopilot-report/1',
      weekKey: opts.weekKey,
      generatedAt,
      baseUrl,
      datasetRequested: opts.dataset,
      datasetId: selectedDatasetId,
      datasetReason,
      budget: opts.budget,
      maxTrials: opts.maxTrials,
      plannedEvoWorstCase,
      plannedInductionWorstCase: effectiveInduction,
      plannedWorstCaseTrials,
      actualTrialsDelta,
      step2SkippedReason,
      dryRun: opts.dryRun,
      reportWritten: false,
      notes,
      errorCode: null,
      errorMessage: null,
      nCumulativeBefore: nBefore,
      nCumulativeAfter: nAfter,
      observedReadiness,
      runIds: { ...runIds },
      ablationCheckedGenomeIds: [...ablationCheckedGenomeIds],
      arenaId: effectiveArenaId,
      arenaGenomeIds: effectiveArenaGenomes,
      arenaReused: trackedArenaReused,
      finalLedgerHash: trackedFinalLedgerHash,
      championSummary: {
        evolutionGenomeId: step1ChampionId,
        guardrailGenomeId: step2ChampionId,
        arenaWinnerGenomeId,
        arenaWinnerScore,
      },
      candidateRegistered,
      registeredCandidates: effectiveRegCands,
      ...overrides,
      // 어떠한 조기 반환·스킵·오류에서도 campaignCheckpoints · outcomeHistory · alertDecision은 절대 소실되지 않도록 강제 보존
      campaignCheckpoints: mergedCheckpoints,
      outcomeHistory,
      alertDecision,
      // dryRun에서는 항상 reportWritten=false, detail·notes 투명 고지 강제
      ...(opts.dryRun ? { reportWritten: false, detail, notes } : {}),
    };
  };

  const lockSkipStatePath = deriveLockSkipStatePath(lockPath, reportPath, opts.cwd);
  const lockSkipMutexWaitMs = opts.lockSkipMutexTimeoutMs ?? 5_000;

  const finalize = async (report: AutopilotReport): Promise<AutopilotReport> => {
    if (!opts.dryRun) {
      // [R2-M4b] 소유자 종료 시 파일시스템 뮤텍스 임계구역 안에서 최신 사이드카를 재조회해
      // 소유자 실행 도중 동시 패배자가 이미 울린 Tier 1 경보와 중복 에스컬레이션되지 않도록 정합화한다.
      return await withLockSkipStateMutex(
        lockSkipStatePath,
        async (hasMutex) => {
          const freshSidecar = await inspectLockSkipSidecarFile(lockSkipStatePath);
          const freshLockSkips =
            freshSidecar.kind === 'valid_sidecar' ? freshSidecar.entries : [];
          const freshMergedPrior = mergeOwnerAndLockSkipHistories(
            baseReportOutcomeHistory,
            freshLockSkips,
          );
          const refreshed = evaluateAutopilotAlertDecision({
            weekKey: report.weekKey,
            generatedAt: report.generatedAt,
            status: report.status,
            errorCode: report.errorCode,
            exitCode: report.exitCode,
            datasetId: report.datasetId,
            observedTradingDays: report.observedReadiness?.tradingDays ?? null,
            dryRun: false,
            priorHistory: freshMergedPrior,
            priorMaxObservedTradingDays: baseReportMaxObservedDays,
            allowPersistLockHeld: false,
          });

          const persisted: AutopilotReport = {
            ...report,
            reportWritten: true,
            outcomeHistory: refreshed.outcomeHistory,
            alertDecision: refreshed.alertDecision,
          };
          await writeReportAtomically(reportPath, persisted);
          persistedCampaignCheckpoints = persisted.campaignCheckpoints;
          baseReportOutcomeHistory = persisted.outcomeHistory;
          persistedOutcomeHistory = persisted.outcomeHistory;
          baseReportMaxObservedDays = persisted.alertDecision.maxObservedTradingDaysSeen;
          persistedMaxObservedDays = persisted.alertDecision.maxObservedTradingDaysSeen;

          if (
            hasMutex &&
            freshSidecar.kind === 'valid_sidecar' &&
            !NON_PERSISTED_REPORT_OUTCOME_STATUS_SET.has(persisted.status)
          ) {
            const pruned = freshSidecar.entries.filter((e) => e.weekKey !== persisted.weekKey);
            if (pruned.length !== freshSidecar.entries.length) {
              await writeLockSkipHistoryAtomically(lockSkipStatePath, pruned);
            }
          }
          return persisted;
        },
        lockSkipMutexWaitMs,
      );
    }
    return { ...report, reportWritten: false };
  };

  let lockHandle: AcquiredLockHandle | null = null;
  if (!opts.dryRun) {
    const acquired = await acquireLocalFileLock(lockPath, opts.weekKey, opts.timeoutMs);
    if (!acquired.acquired) {
      // [R1-M4 · R2-M4a..M4d] 락 소유자의 reportPath를 단 1바이트도 덮어쓰지 않고 파일시스템 뮤텍스 보호 하의
      // lockSkipStatePath에만 SKIPPED_LOCK_HELD 이력을 집계·저장한다.
      return await withLockSkipStateMutex(
        lockSkipStatePath,
        async (hasMutex) => {
          const sidecarInspect = await inspectLockSkipSidecarFile(lockSkipStatePath);
          const ownerRead = await readPreviousReport(reportPath, opts.readReportFile);
          let ownerHistory: AutopilotOutcomeHistoryEntry[] = [];
          let existingSameWeekOwnerEntry: AutopilotOutcomeHistoryEntry | null = null;
          if (ownerRead.ok && ownerRead.report) {
            const ownerCkpts = extractCampaignCheckpoints(ownerRead.report);
            const ownerOutcome = extractPriorOutcomeState(ownerRead.report, ownerCkpts);
            ownerHistory = ownerOutcome.history;
            existingSameWeekOwnerEntry =
              ownerHistory.find(
                (e) => e.weekKey === opts.weekKey && e.status !== 'SKIPPED_LOCK_HELD',
              ) ?? null;
            persistedCampaignCheckpoints = ownerCkpts;
            persistedMaxObservedDays = ownerOutcome.maxObservedTradingDaysSeen;
          }

          // [R2-M4d] 손상된 JSON 사이드카 발견 시 원본 파일을 덮어쓰지 않고 보존하며 즉시 무결성 경보를 발생시킨다.
          if (sidecarInspect.kind === 'corrupt') {
            persistedOutcomeHistory = ownerHistory;
            const corruptMsg = `락 스킵 사이드카 무결성 손상 감지(원본 보존): ${sidecarInspect.message}`;
            const corruptReport = buildReport({
              status: 'SKIPPED_LOCK_HELD',
              errorCode: 'LOCK_SKIP_STATE_CORRUPT',
              errorMessage: corruptMsg,
              detail: `${acquired.reason} · ${corruptMsg}`,
              notes: [acquired.reason, `LOCK_SKIP_STATE_CORRUPT: ${sidecarInspect.message}`],
              reportWritten: false,
              exitCode: 0,
            });
            return {
              ...corruptReport,
              outcomeHistory: [...ownerHistory],
              alertDecision: {
                ...corruptReport.alertDecision,
                tier: 'tier2_hard_failure',
                reason: 'LOCK_SKIP_STATE_CORRUPT',
                escalationConditionMet: true,
                dedupedRepeatAlert: false,
                shouldEscalate: !opts.dryRun,
                escalationSignature: 'tier2_hard_failure::LOCK_SKIP_STATE_CORRUPT',
              },
            };
          }

          const lockSkipEntries =
            sidecarInspect.kind === 'valid_sidecar' ? sidecarInspect.entries : [];
          persistedOutcomeHistory = mergeOwnerAndLockSkipHistories(ownerHistory, lockSkipEntries);

          const skippedReport = buildReport({
            status: 'SKIPPED_LOCK_HELD',
            detail: acquired.reason,
            notes: [acquired.reason],
            reportWritten: false,
            exitCode: 0,
          });

          let blockCommitReason:
            | 'LOCK_SKIP_PERSISTENCE_UNAVAILABLE'
            | 'LOCK_SKIP_STATE_UNCOMMITTED'
            | null = null;
          if (!hasMutex || sidecarInspect.kind === 'foreign_json') {
            blockCommitReason = 'LOCK_SKIP_PERSISTENCE_UNAVAILABLE';
          } else if (existingSameWeekOwnerEntry) {
            const activeLockStartedAt = await readActiveLockStartedAt(lockPath);
            const activeLockMs = activeLockStartedAt ? Date.parse(activeLockStartedAt) : Number.NaN;
            const ownerDoneMs = Date.parse(existingSameWeekOwnerEntry.generatedAt);
            if (
              !Number.isFinite(activeLockMs) ||
              (Number.isFinite(ownerDoneMs) && activeLockMs <= ownerDoneMs)
            ) {
              blockCommitReason = 'LOCK_SKIP_STATE_UNCOMMITTED';
            }
          }

          if (blockCommitReason === null) {
            try {
              const updatedLockSkips = skippedReport.outcomeHistory.filter(
                (entry) => entry.status === 'SKIPPED_LOCK_HELD',
              );
              await writeLockSkipHistoryAtomically(lockSkipStatePath, updatedLockSkips);
            } catch {
              blockCommitReason = 'LOCK_SKIP_PERSISTENCE_UNAVAILABLE';
            }
          }

          // [R2-M4c] 사이드카에 영속 커밋되지 않은 SKIPPED_LOCK_HELD는 절대 미영속 중복 경보를 울리지 않는다.
          if (blockCommitReason !== null) {
            const unpersistedNote =
              blockCommitReason === 'LOCK_SKIP_PERSISTENCE_UNAVAILABLE'
                ? 'LOCK_SKIP_PERSISTENCE_UNAVAILABLE: 사이드카 뮤텍스 미획득 또는 외부 스키마 경로 충돌로 미영속 중복 경보를 억제했습니다.'
                : 'LOCK_SKIP_STATE_UNCOMMITTED: 동일 주차 선행 소유자 실행 결과가 이미 정착되어 미영속 중복 경보를 억제했습니다.';
            return {
              ...skippedReport,
              outcomeHistory: [...persistedOutcomeHistory],
              notes: [...skippedReport.notes, unpersistedNote],
              alertDecision: {
                ...skippedReport.alertDecision,
                reason: skippedReport.alertDecision.escalationConditionMet
                  ? blockCommitReason
                  : skippedReport.alertDecision.reason,
                dedupedRepeatAlert: false,
                shouldEscalate: false,
              },
            };
          }

          return skippedReport;
        },
        lockSkipMutexWaitMs,
      );
    }
    lockHandle = acquired.handle;
  }

  try {
    // 락 획득 직후(모든 네트워크 호출 및 조기 반환 이전) 기존 체크포인트 로드:
    // ENOENT 외 읽기/파싱/스키마 오류 시 기존 리포트를 1바이트도 덮어쓰지 않고 락 해제 후 즉시 실패 종료
    if (!opts.dryRun) {
      const prevRead = await readPreviousReport(reportPath, opts.readReportFile);
      if (!prevRead.ok) {
        return buildReport({
          status: 'FAILED_CHECKPOINT_READ',
          reportWritten: false,
          errorCode: prevRead.code,
          errorMessage: prevRead.message,
          detail: `기존 체크포인트 리포트 읽기/파싱 실패(${prevRead.code})로 원본 파일을 덮어쓰지 않고 중단합니다: ${prevRead.message}`,
          exitCode: 1,
        });
      }
      persistedCampaignCheckpoints = extractCampaignCheckpoints(prevRead.report);
      const priorOutcome = extractPriorOutcomeState(prevRead.report, persistedCampaignCheckpoints);
      baseReportOutcomeHistory = priorOutcome.history;
      baseReportMaxObservedDays = priorOutcome.maxObservedTradingDaysSeen;
      const initialSidecar = await inspectLockSkipSidecarFile(lockSkipStatePath);
      const priorLockSkips =
        initialSidecar.kind === 'valid_sidecar' ? initialSidecar.entries : [];
      persistedOutcomeHistory = mergeOwnerAndLockSkipHistories(
        baseReportOutcomeHistory,
        priorLockSkips,
      );
      persistedMaxObservedDays = baseReportMaxObservedDays;
    }

    // 1. 사전 조회: GET /api/research/overview + GET /api/research/datasets
    let overview: ResearchOverviewDto;
    let datasets: ResearchDatasetDto[];
    try {
      const [ovRes, dsRes] = await Promise.all([
        callApi<ResearchOverviewDto>('GET', '/api/research/overview'),
        callApi<{ datasets: ResearchDatasetDto[] }>('GET', '/api/research/datasets'),
      ]);
      overview = ovRes.data;
      datasets = Array.isArray(dsRes.data?.datasets) ? dsRes.data.datasets : overview.datasets ?? [];
    } catch (err) {
      if (err instanceof ResearchClientError && err.isConnectionError) {
        return await finalize(
          buildReport({
            status: 'SKIPPED_SERVER_UNAVAILABLE',
            detail: `연구 백엔드(${baseUrl})가 응답하지 않아 자동 기동 없이 Fail-Closed 종료합니다.`,
            errorCode: 'SERVER_UNAVAILABLE',
            errorMessage: err.message,
            exitCode: EX_TEMPFAIL,
          }),
        );
      }
      throw err;
    }

    nCumulativeBefore =
      typeof overview.nCumulative === 'number'
        ? overview.nCumulative
        : overview.counts?.trialsCumulative ?? 0;

    const observedDs = datasets.find(d => d.id === 'observed-daily-local');
    const observedTradingDays =
      observedDs && Number.isFinite(observedDs.tradingDays)
        ? Math.max(0, Math.floor(observedDs.tradingDays))
        : 0;
    observedReadiness = {
      tradingDays: observedTradingDays,
      requiredForResearch: MIN_RESEARCH_TRADING_DAYS as 252,
      requiredForPromotion: MIN_PROMOTION_TRADING_DAYS as 756,
    };

    // 2. DSR 보호 데이터셋 정책 판정
    if (opts.dataset === 'auto') {
      selectedDatasetId = 'observed-daily-local';
      if (observedTradingDays >= MIN_RESEARCH_TRADING_DAYS) {
        datasetReason = 'AUTO_SELECTED_OBSERVED_SUFFICIENT';
      } else {
        datasetReason = 'OBSERVED_INSUFFICIENT_TRADING_DAYS_NO_SYNTHETIC_FALLBACK';
        const baseDetail = opts.dryRun
          ? `관측 일봉 ${observedTradingDays}일 < 연구 최소 ${MIN_RESEARCH_TRADING_DAYS}일 — DSR 보호 대상(합성 폴백 금지)`
          : `관측 일봉 ${observedTradingDays}일 < 연구 최소 ${MIN_RESEARCH_TRADING_DAYS}일 — DSR 보호를 위해 합성 폴백 없이 진단 리포트만 저장합니다.`;
        return await finalize(
          buildReport({
            status: 'SKIPPED_OBSERVED_INSUFFICIENT',
            detail: baseDetail,
            nCumulativeAfter: nCumulativeBefore,
            exitCode: 0,
          }),
        );
      }
    } else if (opts.dataset === 'observed-daily-local') {
      selectedDatasetId = 'observed-daily-local';
      if (observedTradingDays < MIN_RESEARCH_TRADING_DAYS) {
        datasetReason = 'EXPLICIT_OBSERVED_INSUFFICIENT_TRADING_DAYS';
        return await finalize(
          buildReport({
            status: 'SKIPPED_OBSERVED_INSUFFICIENT',
            detail: `명시된 observed-daily-local 표본이 ${observedTradingDays}일로 최소 기준(${MIN_RESEARCH_TRADING_DAYS}일) 미만입니다.`,
            nCumulativeAfter: nCumulativeBefore,
            exitCode: EX_USAGE,
          }),
        );
      }
      datasetReason = 'EXPLICIT_OBSERVED_DAILY_LOCAL';
    } else {
      selectedDatasetId = 'synthetic-regime-benchmark';
      datasetReason = 'EXPLICIT_SYNTHETIC_BENCHMARK';
    }

    // 3. --dry-run 모드: 모든 진단 사유를 일관된 투명 고지(DRY_RUN_READ_ONLY_NOTE)와 함께 반환(디스크 미기록)
    if (opts.dryRun) {
      const diagNotes: string[] = [];
      if ((overview.counts?.activeRuns ?? 0) > 0) diagNotes.push(`활성 수동 라운드 ${overview.counts.activeRuns}건`);
      if (overview.riskHalted) diagNotes.push('전역 긴급정지 활성');
      if (plannedEvoWorstCase > opts.maxTrials) {
        diagNotes.push(`1단계 최악 시행(${plannedEvoWorstCase}) > 상한(${opts.maxTrials})`);
      } else if (plannedEvoWorstCase + defaultInductionMax > opts.maxTrials) {
        diagNotes.push(`2단계 가드레일 유도는 실측 잔여 예산에 따라 생략될 수 있음(상한 ${opts.maxTrials})`);
      }
      return buildReport({
        status: 'DRY_RUN_OK',
        notes: diagNotes,
        detail:
          diagNotes.length > 0
            ? `${DRY_RUN_READ_ONLY_NOTE} · 사전 진단: ${diagNotes.join(', ')}`
            : `${DRY_RUN_READ_ONLY_NOTE} · 대상=${selectedDatasetId}, budget=${opts.budget}, 1단계 상한=${plannedEvoWorstCase}, 2단계 최대 상한=${defaultInductionMax}, --max-trials=${opts.maxTrials}`,
        nCumulativeAfter: nCumulativeBefore,
        exitCode: 0,
      });
    }

    // 4. 활성 수동 실행 · 전역 긴급정지 · 1단계 사전 시행 예산 차단
    if ((overview.counts?.activeRuns ?? 0) > 0) {
      return await finalize(
        buildReport({
          status: 'SKIPPED_ACTIVE_RUN_EXISTS',
          detail: `진행 중인 연구 라운드(${overview.counts.activeRuns}건)가 있어 수동 작업 보호를 위해 스킵합니다.`,
          nCumulativeAfter: nCumulativeBefore,
          exitCode: 0,
        }),
      );
    }

    if (overview.riskHalted === true) {
      return await finalize(
        buildReport({
          status: 'SKIPPED_RISK_HALTED',
          detail: '전역 긴급정지(Fail-Closed)가 활성 상태이므로 자동화 파이프라인을 스킵합니다.',
          nCumulativeAfter: nCumulativeBefore,
          exitCode: 0,
        }),
      );
    }

    if (plannedEvoWorstCase > opts.maxTrials) {
      return await finalize(
        buildReport({
          status: 'SKIPPED_TRIAL_BUDGET_EXCEEDED',
          detail: `1단계 진화 최악 예상 시행 수(${plannedEvoWorstCase})가 허용 상한 --max-trials(${opts.maxTrials})를 초과해 쓰기 호출 0건으로 사전 차단했습니다.`,
          nCumulativeAfter: nCumulativeBefore,
          exitCode: 0,
        }),
      );
    }

    // 현재 (weekKey, datasetId) 캠페인의 기존 체크포인트 후보 이력 로드
    const initialCampaignCkpt = getActiveCampaignCheckpoint();
    if (initialCampaignCkpt) {
      trackedRegisteredCandidates = [...initialCampaignCkpt.registeredCandidates];
    }

    const datasetSlug = selectedDatasetId === 'synthetic-regime-benchmark' ? 'synth' : 'obs';

    const pollRunToTerminal = async (runId: string): Promise<ResearchRunDto | null> => {
      const safeRunId = assertSafePathSegment(runId, 'runId');
      while (Date.now() < deadlineAt) {
        const detail = await callApi<{ run: ResearchRunDto }>('GET', `/api/research/runs/${safeRunId}`);
        const run = detail.data.run;
        if (run.state === 'completed' || run.state === 'failed' || run.state === 'cancelled' || run.state === 'paused') {
          return run;
        }
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) break;
        await sleepMs(Math.min(pollIntervalMs, remaining));
      }
      return null;
    };

    // 5. Step 1 — 무제한 진화 라운드 (주간 멱등키)
    let step1Run: ResearchRunDto;
    try {
      const s1Start = await callApi<{ run: ResearchRunDto; replayed: boolean }>('POST', '/api/research/runs', {
        datasetId: selectedDatasetId,
        seed: `autopilot-${opts.weekKey}-evo`,
        mode: 'evolution',
        budgetPreset: opts.budget,
        idempotencyKey: `autopilot-${opts.weekKey}-${datasetSlug}-s1-evo-${opts.budget}`,
      });
      runIds.evolution = s1Start.data.run.id;
      const settled = await pollRunToTerminal(s1Start.data.run.id);
      if (!settled) {
        return await finalize(
          buildReport({
            status: 'TIMEOUT_LEFT_RUNNING',
            detail: `1단계 진화 라운드(${runIds.evolution})가 제한 시간을 초과해 강제 취소 없이 실행 상태를 유지한 채 종료합니다.`,
            nCumulativeAfter: null,
            exitCode: EX_TIMEOUT,
          }),
        );
      }
      step1Run = settled;
    } catch (err) {
      if (err instanceof ResearchClientError && err.status === 429) {
        return await finalize(
          buildReport({
            status: 'SKIPPED_CONCURRENCY_LIMIT',
            detail: `1단계 진화 시작 시 동시 실행 상한(429 ${err.code})으로 스킵합니다.`,
            nCumulativeAfter: nCumulativeBefore,
            exitCode: 0,
          }),
        );
      }
      throw err;
    }

    if (step1Run.state !== 'completed') {
      return await finalize(
        buildReport({
          status: 'FAILED',
          detail: `1단계 진화 라운드(${step1Run.id})가 완료되지 못했습니다(state=${step1Run.state}).`,
          errorCode: step1Run.errorCode ?? `RUN_${step1Run.state.toUpperCase()}`,
          errorMessage: `1단계 라운드 비정상 종료(${step1Run.state})`,
          nCumulativeAfter: step1Run.summary?.nCumulative ?? null,
          exitCode: 1,
        }),
      );
    }

    step1ChampionId = step1Run.summary?.championGenomeId || step1Run.progress.championGenomeId;

    // 6. 단계 간(Inter-stage) 실측 잔여 시행 예산 검증 후 Step 2 실행 여부 결정
    const afterStep1Ov = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
    const afterStep1NCumulative =
      typeof afterStep1Ov.data.nCumulative === 'number'
        ? afterStep1Ov.data.nCumulative
        : afterStep1Ov.data.counts?.trialsCumulative ?? nCumulativeBefore;
    const usedAfterStep1 = Math.max(0, afterStep1NCumulative - nCumulativeBefore);

    let parentRuleCount = 6;
    if (step1ChampionId) {
      try {
        const safeChampId = assertSafePathSegment(step1ChampionId, 'genomeId');
        const champDetail = await callApi<{ genome: ResearchGenomeDto }>(
          'GET',
          `/api/research/genomes/${safeChampId}`,
        );
        const rec = champDetail.data.genome;
        if (rec.unconstrained || rec.genome?.risk?.unconstrained) {
          parentRuleCount = 0;
        } else if (Array.isArray(rec.genome?.risk?.rules)) {
          parentRuleCount = rec.genome.risk.rules.length;
        }
      } catch {
        parentRuleCount = 6;
      }
    }

    plannedInductionWorstCase = estimateWorstCaseInductionTrials(opts.budget, parentRuleCount);
    let step2Run: ResearchRunDto | null = null;

    if (usedAfterStep1 + plannedInductionWorstCase > opts.maxTrials) {
      step2SkippedReason = 'TRIAL_BUDGET_REMAINING_INSUFFICIENT';
    } else {
      try {
        const safeRun1Id = assertSafePathSegment(step1Run.id, 'runId');
        const s2Start = await callApi<{ run: ResearchRunDto; replayed: boolean }>(
          'POST',
          `/api/research/runs/${safeRun1Id}/branch`,
          {
            genomeId: step1ChampionId,
            seed: `autopilot-${opts.weekKey}-gi`,
            mode: 'guardrail_induction',
            budgetPreset: opts.budget,
            datasetId: selectedDatasetId,
            idempotencyKey: `autopilot-${opts.weekKey}-${datasetSlug}-s2-gi-${opts.budget}`,
          },
        );
        runIds.guardrailInduction = s2Start.data.run.id;
        const settled = await pollRunToTerminal(s2Start.data.run.id);
        if (!settled) {
          return await finalize(
            buildReport({
              status: 'TIMEOUT_LEFT_RUNNING',
              detail: `2단계 가드레일 유도 라운드(${runIds.guardrailInduction})가 제한 시간을 초과해 강제 취소 없이 유지한 채 종료합니다.`,
              nCumulativeAfter: null,
              exitCode: EX_TIMEOUT,
            }),
          );
        }
        step2Run = settled;
      } catch (err) {
        if (err instanceof ResearchClientError && err.status === 429) {
          return await finalize(
            buildReport({
              status: 'SKIPPED_CONCURRENCY_LIMIT',
              detail: `2단계 분기 시작 시 동시 실행 상한(429 ${err.code})으로 스킵합니다.`,
              nCumulativeAfter: afterStep1NCumulative,
              exitCode: 0,
            }),
          );
        }
        throw err;
      }

      if (step2Run.state !== 'completed') {
        return await finalize(
          buildReport({
            status: 'FAILED',
            detail: `2단계 가드레일 유도 라운드(${step2Run.id})가 완료되지 못했습니다(state=${step2Run.state}).`,
            errorCode: step2Run.errorCode ?? `RUN_${step2Run.state.toUpperCase()}`,
            errorMessage: `2단계 라운드 비정상 종료(${step2Run.state})`,
            nCumulativeAfter: step2Run.summary?.nCumulative ?? null,
            exitCode: 1,
          }),
        );
      }

      step2ChampionId = step2Run.summary?.championGenomeId || step2Run.progress.championGenomeId;
    }

    const finalChampionId = step2ChampionId ?? step1ChampionId;
    const finalSourceRunId = step2Run ? step2Run.id : step1Run.id;

    // 7. Step 3 — 챔피언 U/H/E Paired Ablation 점검
    const ablationTargets = Array.from(new Set([step1ChampionId, step2ChampionId].filter((v): v is string => Boolean(v))));
    for (const gid of ablationTargets) {
      try {
        const safeGid = assertSafePathSegment(gid, 'genomeId');
        await callApi<Record<string, unknown>>('GET', `/api/research/ablation/${safeGid}`);
        ablationCheckedGenomeIds.push(gid);
      } catch (err) {
        if (!(err instanceof ResearchClientError && err.status === 422)) {
          throw err;
        }
      }
    }

    // 8. Step 4 — DEMO Shadow Arena (체크포인트 직접 GET · 수동 paused 비침범 · IN_PROGRESS 체크포인트)
    const genomesRes = await callApi<{ genomes: ResearchGenomeDto[] }>('GET', '/api/research/genomes?limit=50');
    const preferredArenaIds = [step2ChampionId, step1ChampionId].filter((v): v is string => Boolean(v));
    const participants = selectArenaParticipants(preferredArenaIds, genomesRes.data.genomes ?? [], 6);
    const participantSig = sortedGenomeSignature(participants);

    const isSameCombo = (s: ResearchArenaDto) =>
      s.datasetId === selectedDatasetId && sortedGenomeSignature(s.genomeIds) === participantSig;
    const isResumableState = (s: ResearchArenaDto) =>
      s.state === 'ready' || s.state === 'running' || s.state === 'paused';

    let currentArena: ResearchArenaDto | null = null;

    // 8-a. 동일 (weekKey, datasetId) 캠페인 체크포인트 arenaId가 있으면 참가자 목록 변동과 무관하게 직접 GET /arena/:id로 고정 채택
    const activeCkptForArena = getActiveCampaignCheckpoint();
    if (activeCkptForArena?.arenaId && SAFE_ID_RE.test(activeCkptForArena.arenaId)) {
      try {
        const safePrevArenaId = assertSafePathSegment(activeCkptForArena.arenaId, 'arenaId');
        const directRes = await callApi<{ arena: ResearchArenaDto }>(
          'GET',
          `/api/research/arena/${safePrevArenaId}`,
        );
        const directArena = directRes.data.arena;
        if (
          directArena &&
          directArena.datasetId === selectedDatasetId &&
          (directArena.state === 'completed' || isResumableState(directArena))
        ) {
          currentArena = directArena;
          trackedArenaId = directArena.id;
          trackedArenaGenomeIds = [...directArena.genomeIds];
          trackedArenaReused = true;
        }
      } catch (err) {
        if (!(err instanceof ResearchClientError && err.status === 404)) {
          throw err;
        }
      }
    }

    // 8-b. 체크포인트가 없거나 cancelled/halted/404일 때만 원장 목록에서 'completed' 동일 주차·동일 조합 재사용 (수동 paused/running/ready 침범 금지)
    if (!currentArena) {
      const arenasRes = await callApi<{ sessions: ResearchArenaDto[] }>('GET', '/api/research/arena?limit=50');
      const existingSessions = arenasRes.data.sessions ?? [];
      const sameWeekCompleted = existingSessions.find(
        s => s.state === 'completed' && isSameCombo(s) && computeKstIsoWeekKey(new Date(s.createdAt)) === opts.weekKey,
      );
      if (sameWeekCompleted) {
        currentArena = sameWeekCompleted;
        trackedArenaId = sameWeekCompleted.id;
        trackedArenaGenomeIds = [...sameWeekCompleted.genomeIds];
        trackedArenaReused = true;
      }
    }

    // 8-c. 신규 Arena 생성
    if (!currentArena && participants.length >= 2) {
      const preArenaOv = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
      if (preArenaOv.data.riskHalted === true) {
        return await finalize(
          buildReport({
            status: 'SKIPPED_RISK_HALTED',
            detail: 'Shadow Arena 시작 직전 전역 긴급정지가 감지되어 아레나·후보 단계를 즉시 중단했습니다.',
            nCumulativeAfter: preArenaOv.data.nCumulative,
            exitCode: 0,
          }),
        );
      }

      const started = await callApi<{ arena: ResearchArenaDto }>('POST', '/api/research/arena/start', {
        genomeIds: participants,
        datasetId: selectedDatasetId,
        speedMode: 'batch',
      });
      currentArena = started.data.arena;
      trackedArenaId = currentArena.id;
      trackedArenaGenomeIds = [...currentArena.genomeIds];
      trackedArenaReused = false;

      // arena/start 직후 IN_PROGRESS 체크포인트 리포트 즉시 저장
      const ckptReport = buildReport({
        status: 'IN_PROGRESS',
        reportWritten: true,
        detail: `Shadow Arena(${currentArena.id}) 실행 중 체크포인트 기록`,
        nCumulativeAfter: preArenaOv.data.nCumulative,
        exitCode: 0,
      });
      await writeReportAtomically(reportPath, ckptReport);
      persistedCampaignCheckpoints = ckptReport.campaignCheckpoints;
    }

    if (currentArena) {
      let activeArena: ResearchArenaDto = currentArena;
      trackedArenaId = activeArena.id;
      let stepSafetyGuard = 0;

      while (
        activeArena.state !== 'completed' &&
        activeArena.state !== 'halted' &&
        activeArena.state !== 'cancelled' &&
        stepSafetyGuard < ARENA_STEP_SAFETY_LIMIT
      ) {
        stepSafetyGuard += 1;
        if (Date.now() >= deadlineAt) {
          return await finalize(
            buildReport({
              status: 'TIMEOUT_LEFT_RUNNING',
              detail: `Shadow Arena(${activeArena.id}) 스텝 중 제한 시간을 초과했습니다.`,
              nCumulativeAfter: null,
              exitCode: EX_TIMEOUT,
            }),
          );
        }

        const preStepOv = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
        if (preStepOv.data.riskHalted === true) {
          return await finalize(
            buildReport({
              status: 'SKIPPED_RISK_HALTED',
              detail: 'Shadow Arena 스텝 직전 전역 긴급정지가 감지되어 즉시 중단했습니다.',
              nCumulativeAfter: preStepOv.data.nCumulative,
              exitCode: 0,
            }),
          );
        }

        const safeArenaId = assertSafePathSegment(activeArena.id, 'arenaId');
        try {
          const stepped = await callApi<{ arena: ResearchArenaDto }>(
            'POST',
            `/api/research/arena/${safeArenaId}/step`,
            { expectedRevision: activeArena.revision },
          );
          activeArena = stepped.data.arena;
        } catch (err) {
          // 오직 409 REVISION_CONFLICT인 경우에만 GET 2종(overview·arena) 후 재시도 POST 직전에 마감 재확인
          if (err instanceof ResearchClientError && err.status === 409 && err.code === 'REVISION_CONFLICT') {
            if (Date.now() >= deadlineAt) {
              return await finalize(
                buildReport({
                  status: 'TIMEOUT_LEFT_RUNNING',
                  detail: `Shadow Arena(${activeArena.id}) 409 재시도 전 제한 시간을 초과했습니다.`,
                  nCumulativeAfter: null,
                  exitCode: EX_TIMEOUT,
                }),
              );
            }
            const retryOv = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
            if (retryOv.data.riskHalted === true) {
              return await finalize(
                buildReport({
                  status: 'SKIPPED_RISK_HALTED',
                  detail: 'Shadow Arena 409 재시도 직전 전역 긴급정지가 감지되어 중단했습니다.',
                  nCumulativeAfter: retryOv.data.nCumulative,
                  exitCode: 0,
                }),
              );
            }
            const refreshed = await callApi<{ arena: ResearchArenaDto }>('GET', `/api/research/arena/${safeArenaId}`);
            activeArena = refreshed.data.arena;
            if (
              activeArena.state === 'completed' ||
              activeArena.state === 'halted' ||
              activeArena.state === 'cancelled'
            ) {
              break;
            }
            // 두 GET 조회 완료 직후, 재시도 POST 직전 기한 재검사
            if (Date.now() >= deadlineAt) {
              return await finalize(
                buildReport({
                  status: 'TIMEOUT_LEFT_RUNNING',
                  detail: `Shadow Arena(${activeArena.id}) 409 재조회 직후 제한 시간을 초과해 재시도 POST 없이 종료합니다.`,
                  nCumulativeAfter: null,
                  exitCode: EX_TIMEOUT,
                }),
              );
            }
            const retried = await callApi<{ arena: ResearchArenaDto }>(
              'POST',
              `/api/research/arena/${safeArenaId}/step`,
              { expectedRevision: activeArena.revision },
            );
            activeArena = retried.data.arena;
          } else {
            throw err;
          }
        }
      }

      trackedFinalLedgerHash = activeArena.finalLedgerHash;
      arenaWinnerGenomeId = activeArena.standings[0]?.genomeId ?? null;
      arenaWinnerScore = activeArena.standings[0]?.totalScore ?? null;

      if (activeArena.state === 'halted') {
        const postHaltOv = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
        return await finalize(
          buildReport({
            status: 'SKIPPED_RISK_HALTED',
            detail: `Shadow Arena(${activeArena.id})가 전역 긴급정지로 중단되었습니다.`,
            nCumulativeAfter: postHaltOv.data.nCumulative,
            exitCode: 0,
          }),
        );
      }

      if (activeArena.state === 'cancelled') {
        const postCancelOv = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
        return await finalize(
          buildReport({
            status: 'ARENA_CANCELLED',
            detail: `Shadow Arena(${activeArena.id})가 취소(cancelled) 상태로 종료되어 완료 및 후보 등록을 중단합니다.`,
            errorCode: 'ARENA_CANCELLED',
            errorMessage: 'Arena 세션이 취소되었습니다.',
            nCumulativeAfter: postCancelOv.data.nCumulative,
            exitCode: 1,
          }),
        );
      }

      if (activeArena.state !== 'completed') {
        const postLimitOv = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
        return await finalize(
          buildReport({
            status: 'ARENA_INCOMPLETE_STEP_LIMIT',
            detail: `Shadow Arena(${activeArena.id})가 안전 상한(${ARENA_STEP_SAFETY_LIMIT}스텝) 내에 완료되지 못했습니다(state=${activeArena.state}).`,
            errorCode: 'ARENA_INCOMPLETE_STEP_LIMIT',
            errorMessage: `Arena 미완료(state=${activeArena.state})`,
            nCumulativeAfter: postLimitOv.data.nCumulative,
            exitCode: 1,
          }),
        );
      }
    }

    // 9. Step 5 — 승격 후보 등록 진단 (체크포인트 registeredCandidates + GET /candidates 양쪽 대조로 100건 초과 중복 차단)
    if (opts.registerCandidates && finalChampionId) {
      const preCandOv = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
      if (preCandOv.data.riskHalted !== true) {
        const matchedCheckpoint = trackedRegisteredCandidates.find(
          c => c.runId === finalSourceRunId && c.genomeId === finalChampionId,
        );
        if (matchedCheckpoint) {
          candidateRegistered = {
            id: matchedCheckpoint.candidateId,
            genomeId: matchedCheckpoint.genomeId,
            eligible: matchedCheckpoint.eligible,
            primaryReason: matchedCheckpoint.primaryReason,
            reused: true,
          };
        } else {
          const existingCands = await callApi<{ candidates: ResearchCandidateDto[] }>(
            'GET',
            '/api/research/candidates?limit=100',
          );
          const matchedApi = (existingCands.data.candidates ?? []).find(
            c => c.runId === finalSourceRunId && c.genomeId === finalChampionId,
          );
          if (matchedApi) {
            candidateRegistered = {
              id: matchedApi.id,
              genomeId: matchedApi.genomeId,
              eligible: matchedApi.eligible,
              primaryReason: matchedApi.primaryReason ?? null,
              reused: true,
            };
            trackedRegisteredCandidates.push({
              runId: finalSourceRunId,
              genomeId: matchedApi.genomeId,
              candidateId: matchedApi.id,
              eligible: matchedApi.eligible,
              primaryReason: matchedApi.primaryReason ?? null,
            });
          } else {
            const safeTargetRunId = assertSafePathSegment(finalSourceRunId, 'runId');
            const candRes = await callApi<{ candidate: ResearchCandidateDto }>(
              'POST',
              `/api/research/runs/${safeTargetRunId}/candidates`,
              { genomeId: finalChampionId },
            );
            const created = candRes.data.candidate;
            candidateRegistered = {
              id: created.id,
              genomeId: created.genomeId,
              eligible: created.eligible,
              primaryReason: created.primaryReason ?? null,
              reused: false,
            };
            trackedRegisteredCandidates.push({
              runId: finalSourceRunId,
              genomeId: created.genomeId,
              candidateId: created.id,
              eligible: created.eligible,
              primaryReason: created.primaryReason ?? null,
            });
          }
        }
      }
    }

    const finalOv = await callApi<ResearchOverviewDto>('GET', '/api/research/overview');
    const nCumulativeAfter =
      typeof finalOv.data.nCumulative === 'number'
        ? finalOv.data.nCumulative
        : finalOv.data.counts?.trialsCumulative ?? nCumulativeBefore;

    const step2Note = step2SkippedReason ? ` · 2단계 생략(${step2SkippedReason})` : '';

    return await finalize(
      buildReport({
        status: 'COMPLETED',
        detail: `주간 연구 자동화 완료 (${opts.weekKey} · ${selectedDatasetId} · arena=${trackedArenaId ?? 'none'}${trackedArenaReused ? ' 재사용' : ''}${step2Note})`,
        nCumulativeAfter,
        exitCode: 0,
      }),
    );
  } catch (err) {
    const errCode =
      err instanceof ResearchClientError
        ? err.code
        : err instanceof AutopilotCliError
          ? err.code
          : 'AUTOPILOT_RUNTIME_ERROR';
    const errMsg = err instanceof Error ? err.message : String(err);
    return await finalize(
      buildReport({
        status: 'FAILED',
        detail: `연구 자동화 실행 중 오류(${errCode})가 발생해 실패 리포트를 기록하고 종료합니다: ${errMsg}`,
        errorCode: errCode,
        errorMessage: errMsg,
        nCumulativeAfter: null,
        exitCode: 1,
      }),
    );
  } finally {
    if (lockHandle) {
      await lockHandle.release();
    }
  }
}

async function runCliMain(argv: readonly string[]): Promise<void> {
  const wantsJson = argv.includes('--json');
  try {
    const opts = parseAutopilotArgs(argv);
    if (opts.help) {
      process.stdout.write(`${AUTOPILOT_HELP_TEXT}\n`);
      process.exitCode = 0;
      return;
    }
    const report = await runResearchAutopilot(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[research-autopilot] status=${report.status} week=${report.weekKey} dataset=${report.datasetId ?? 'none'} ` +
          `nCumulative=${report.nCumulativeBefore ?? '-'}->${report.nCumulativeAfter ?? '-'} ` +
          `delta=${report.actualTrialsDelta ?? '-'} arena=${report.arenaId ?? 'none'} reportWritten=${report.reportWritten} exit=${report.exitCode}\n${report.detail}\n`,
      );
    }
    process.exitCode = report.exitCode;
  } catch (err) {
    const exitCode = err instanceof AutopilotCliError ? err.exitCode : 1;
    const code = err instanceof AutopilotCliError ? err.code : 'AUTOPILOT_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, code, error: message, exitCode }, null, 2)}\n`);
    } else {
      process.stderr.write(`[research-autopilot] ERROR (${code}): ${message}\n`);
    }
    process.exitCode = exitCode;
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  void runCliMain(process.argv.slice(2));
}
