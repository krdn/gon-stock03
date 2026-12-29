/**
 * 정기 자동화 최신 리포트(`.local/research-autopilot-latest.json`) 읽기 전용 하드닝 리더(`server/research/autopilot-status-reader.ts`).
 * - 기준 경로는 주입된 `workspaceDbPath`(`store.path`)와 동일한 디렉터리의 `research-autopilot-latest.json`이다.
 *   (`STOCK_DB` 환경변수로 기본 `.local/workspace.sqlite` 외 커스텀 경로를 사용하는 경우 해당 디렉터리 기준 파일만 조회한다.)
 * - `:memory:` 또는 빈 워크스페이스 경로에서는 디스크 I/O 0건으로 즉시 `state: 'missing'`을 반환한다.
 * - `lstatSync` 선차단 → `openSync(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` → `fstatSync(fd)` → `readSync(fd)`(정확히 1 MiB+1 상한) →
 *   닫기 전/후 `(dev, ino)` 재대조 단일 fd 하드닝 읽기를 강제한다.
 * - `scripts/research-autopilot.ts`를 import하지 않고 독립 엄격 스키마(`research-autopilot-report/1`)를 검증하며,
 *   `status`, `errorCode`, `datasetReason`, `step2SkippedReason`, `candidateRegistered.primaryReason`을 모두
 *   닫힌 화이트리스트 집합(`ReadonlySet<string>`)으로 제한한다(임의 정규식 통과 금지).
 * - 화이트리스트에 없는 `errorCode`는 원문을 절대 통과시키지 않고 고정 센티널 `'UNKNOWN_ERROR_CODE'`로 치환하며,
 *   `summaryMessage` 역시 고정 한국어 템플릿만 조합해 임의 JSON 문자열 보간 0건을 보장한다.
 * - `generatedAt`이 현재 시각 대비 5분 초과 미래 시각이면 `state: 'error'`(`FUTURE_GENERATED_AT`)로 거부한다.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';

export const AUTOPILOT_REPORT_SCHEMA_VERSION = 'research-autopilot-report/1' as const;
export const AUTOPILOT_REPORT_FILENAME = 'research-autopilot-latest.json' as const;
export const AUTOPILOT_REPORT_MAX_BYTES = 1_048_576; // 1 MiB
export const AUTOPILOT_STALE_AFTER_DAYS = 10 as const;
export const AUTOPILOT_STALE_AFTER_MS = AUTOPILOT_STALE_AFTER_DAYS * 86_400_000; // 864,000,000ms
export const AUTOPILOT_MAX_FUTURE_SKEW_MS = 5 * 60_000; // 5분 초과 미래 시각 차단
export const UNKNOWN_AUTOPILOT_ERROR_CODE = 'UNKNOWN_ERROR_CODE' as const;

const READ_CHUNK_BYTES = 65_536;

const WEEK_KEY_RE = /^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const SAFE_HEX_HASH_RE = /^[A-Fa-f0-9]{8,128}$/;
const SAFE_ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

export const ALLOWED_AUTOPILOT_STATUSES = [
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
] as const;

export const ALLOWED_DATASET_REASONS = [
  'AUTO_SELECTED_OBSERVED_SUFFICIENT',
  'OBSERVED_INSUFFICIENT_TRADING_DAYS_NO_SYNTHETIC_FALLBACK',
  'EXPLICIT_OBSERVED_INSUFFICIENT_TRADING_DAYS',
  'EXPLICIT_OBSERVED_DAILY_LOCAL',
  'EXPLICIT_SYNTHETIC_BENCHMARK',
] as const;

export const ALLOWED_STEP2_SKIPPED_REASONS = [
  'TRIAL_BUDGET_REMAINING_INSUFFICIENT',
] as const;

export const ALLOWED_PROMOTION_REJECTION_CODES = [
  'SYNTHETIC_NOT_PROMOTABLE',
  'RAW_NOT_PROMOTABLE',
  'DEMO_FIXTURE_NOT_PROMOTABLE',
  'UNSUPPORTED_DATASET_KIND',
  'INVALID_SPLIT_COUNTS',
  'INVALID_THRESHOLD',
  'INVALID_METRIC_RANGE',
  'INVALID_TRIAL_COUNTS',
  'INSUFFICIENT_DATA',
  'INSUFFICIENT_FOR_PROMOTION',
  'MISSING_RAW_EXECUTION_BASIS',
  'HALTED_BLOCKED',
  'LOW_DSR_CUMULATIVE',
  'LOW_OOS_POSITIVE_FOLD_RATIO',
  'MIN_ROUND_TRIPS',
  'MIN_TRADE_DAYS',
  'MIN_EXPOSURE',
  'FAILED_2X_COST_STRESS',
  'HARD_GATES_FAILED',
] as const;

/**
 * `scripts/research-autopilot.ts` 및 `/api/research/*`에서 실제로 생성 가능한 오류 코드 닫힌 집합.
 * 목록 외 임의 문자열은 정규식 일치 여부와 무관하게 `'UNKNOWN_ERROR_CODE'`로 정규화한다.
 */
export const ALLOWED_AUTOPILOT_ERROR_CODES = [
  // scripts/research-autopilot.ts 런타임 · 체크포인트 · 락 · CLI 코드
  'SERVER_UNAVAILABLE',
  'REQUEST_FAILED',
  'AUTOPILOT_RUNTIME_ERROR',
  'AUTOPILOT_ERROR',
  'AUTOPILOT_LOCK_HELD',
  'LOCK_SKIP_STATE_CORRUPT',
  'LOCK_SKIP_PERSISTENCE_UNAVAILABLE',
  'LOCK_SKIP_STATE_UNCOMMITTED',
  'ARENA_CANCELLED',
  'ARENA_INCOMPLETE_STEP_LIMIT',
  'RUN_FAILED',
  'RUN_CANCELLED',
  'RUN_PAUSED',
  'RUN_QUEUED',
  'RUN_RUNNING',
  'CHECKPOINT_READ_ERROR',
  'CHECKPOINT_INVALID_JSON',
  'CHECKPOINT_INVALID_SCHEMA',
  'CHECKPOINT_SYMLINK_REJECTED',
  'INVALID_BASE_URL',
  'FORBIDDEN_PROTOCOL',
  'FORBIDDEN_CREDENTIALS',
  'FORBIDDEN_HOST',
  'INVALID_PORT',
  'FORBIDDEN_PORT',
  'INVALID_BASE_URL_PATH',
  'FORBIDDEN_ENDPOINT',
  'FORBIDDEN_QUERY',
  'INVALID_IDENTIFIER',
  'FORBIDDEN_FILE_PATH',
  'FORBIDDEN_PROTECTED_PATH',
  'INVALID_LOCK_FILENAME',
  'INVALID_REPORT_FILENAME',
  'FORBIDDEN_SYMLINK_PATH',
  'FORBIDDEN_FILE_TYPE',
  'SAME_LOCK_AND_REPORT_PATH',
  'MISSING_ARG_VALUE',
  'INVALID_DATASET',
  'FORBIDDEN_DEEP_BUDGET',
  'INVALID_BUDGET',
  'INVALID_MAX_TRIALS',
  'INVALID_WEEK_KEY',
  'INVALID_TIMEOUT',
  'UNKNOWN_ARG',
  'EXPLICIT_OBSERVED_INSUFFICIENT_TRADING_DAYS',
  // server/research/* 공식 HTTP 오류 코드
  'CONCURRENCY_LIMIT_EXCEEDED',
  'REVISION_CONFLICT',
  'IDEMPOTENCY_HASH_MISMATCH',
  'RISK_HALTED',
  'HALTED_BLOCKED',
  'RESEARCH_SERVICE_UNAVAILABLE',
  'SERVICE_CLOSING',
  'SERVICE_DISPOSED',
  'RESEARCH_INTERNAL_ERROR',
  'RESEARCH_ROUTE_NOT_FOUND',
  'DATASET_UNIVERSE_MISMATCH',
  'INVALID_DATASET_ID',
  'RUN_NOT_FOUND',
  'GENOME_NOT_FOUND',
  'ARENA_NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'INVALID_INPUT',
  'INVALID_JSON',
  'INVALID_QUERY',
  'UNKNOWN_QUERY_PARAM',
  'DUPLICATE_QUERY_PARAM',
  'TIMEOUT',
  'WORKER_TIMEOUT',
  'WORKER_CRASHED',
  'SPAWN_FAILED',
  'WORKER_SCRIPT_MISSING',
  'WORKER_EXECUTION_ERROR',
  'WORKER_THREAD_CRASH',
  'WORKER_ABNORMAL_EXIT',
  'INTERRUPTED_REQUIRES_VERIFY',
  // Node POSIX 체크포인트 파일 errno 코드
  'ENOENT',
  'EACCES',
  'EPERM',
  'EIO',
  'EISDIR',
  // scripts/research-autopilot.ts HTTP_${status} 폴백 코드
  'HTTP_400',
  'HTTP_401',
  'HTTP_403',
  'HTTP_404',
  'HTTP_405',
  'HTTP_408',
  'HTTP_409',
  'HTTP_410',
  'HTTP_422',
  'HTTP_429',
  'HTTP_500',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
  // 미분류 센티널
  UNKNOWN_AUTOPILOT_ERROR_CODE,
] as const;

const ALLOWED_STATUS_SET: ReadonlySet<string> = new Set(ALLOWED_AUTOPILOT_STATUSES);
const ALLOWED_DATASET_IDS: ReadonlySet<string> = new Set([
  'synthetic-regime-benchmark',
  'observed-daily-local',
]);
const ALLOWED_BUDGETS: ReadonlySet<string> = new Set(['quick', 'standard']);
const ALLOWED_DATASET_REASON_SET: ReadonlySet<string> = new Set(ALLOWED_DATASET_REASONS);
const ALLOWED_STEP2_SKIPPED_SET: ReadonlySet<string> = new Set(ALLOWED_STEP2_SKIPPED_REASONS);
const ALLOWED_ERROR_CODE_SET: ReadonlySet<string> = new Set(ALLOWED_AUTOPILOT_ERROR_CODES);
const ALLOWED_PROMOTION_REJECTION_SET: ReadonlySet<string> = new Set(
  ALLOWED_PROMOTION_REJECTION_CODES,
);

export type AutopilotReportStatus = (typeof ALLOWED_AUTOPILOT_STATUSES)[number];
export type AutopilotDatasetReason = (typeof ALLOWED_DATASET_REASONS)[number];
export type AutopilotStep2SkippedReason = (typeof ALLOWED_STEP2_SKIPPED_REASONS)[number];
export type AutopilotErrorCode = (typeof ALLOWED_AUTOPILOT_ERROR_CODES)[number];
export type AutopilotPromotionReason = (typeof ALLOWED_PROMOTION_REJECTION_CODES)[number];
export type AutopilotStatusState = 'ok' | 'missing' | 'stale' | 'error';
export type AutopilotReadProbeStage = 'before_open' | 'after_open' | 'after_read' | 'after_close';

export interface AutopilotReadProbeContext {
  parentDir: string;
  filePath: string;
}

const STATUS_SUMMARY_LABELS: Readonly<Record<AutopilotReportStatus, string>> = {
  IN_PROGRESS: '주간 자동화 실행 진행 중',
  COMPLETED: '주간 자동화 정상 완료',
  DRY_RUN_OK: '사전 점검(dry-run) 정상 통과',
  SKIPPED_SERVER_UNAVAILABLE: '연구 서버 미기동으로 자동 스킵',
  SKIPPED_LOCK_HELD: '기존 실행 락 점유로 자동 스킵',
  SKIPPED_ACTIVE_RUN_EXISTS: '진행 중인 라운드 존재로 자동 스킵',
  SKIPPED_RISK_HALTED: '전역 긴급정지 활성으로 자동 스킵',
  SKIPPED_OBSERVED_INSUFFICIENT: '관측 일봉 표본 부족으로 진단만 기록(DSR 보호)',
  SKIPPED_TRIAL_BUDGET_EXCEEDED: '시행 예산 상한 초과로 사전 차단',
  SKIPPED_CONCURRENCY_LIMIT: '동시 실행 상한 도달로 자동 스킵',
  ARENA_CANCELLED: 'Shadow Arena 중단됨',
  ARENA_INCOMPLETE_STEP_LIMIT: 'Shadow Arena 단계 상한 미완료',
  TIMEOUT_LEFT_RUNNING: '제한 시간 초과(실행 중 라운드 유지)',
  FAILED_CHECKPOINT_READ: '체크포인트 읽기 실패',
  FAILED: '자동화 실행 단계 오류',
};

const DATASET_REASON_SUMMARY_LABELS: Readonly<Record<AutopilotDatasetReason, string>> = {
  AUTO_SELECTED_OBSERVED_SUFFICIENT: '실측 일봉 252일 이상 자동 선택',
  OBSERVED_INSUFFICIENT_TRADING_DAYS_NO_SYNTHETIC_FALLBACK: '실측 일봉 부족(합성 폴백 미사용)',
  EXPLICIT_OBSERVED_INSUFFICIENT_TRADING_DAYS: '지정 실측 일봉 표본 부족',
  EXPLICIT_OBSERVED_DAILY_LOCAL: '실측 일봉 명시 지정',
  EXPLICIT_SYNTHETIC_BENCHMARK: '합성 벤치마크 명시 지정',
};

const STEP2_SKIPPED_SUMMARY_LABELS: Readonly<Record<AutopilotStep2SkippedReason, string>> = {
  TRIAL_BUDGET_REMAINING_INSUFFICIENT: '잔여 시행 예산 부족으로 2단계 가드레일 유도 생략',
};

export interface AutopilotStatusReportDto {
  schemaVersion: typeof AUTOPILOT_REPORT_SCHEMA_VERSION;
  weekKey: string;
  generatedAt: string;
  status: AutopilotReportStatus;
  summaryMessage: string;
  errorCode: AutopilotErrorCode | null;
  datasetId: 'synthetic-regime-benchmark' | 'observed-daily-local' | null;
  datasetReason: AutopilotDatasetReason | null;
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
  step2SkippedReason: AutopilotStep2SkippedReason | null;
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
    primaryReason: AutopilotPromotionReason | null;
    reused: boolean;
  } | null;
}

export interface AutopilotStatusResponse {
  state: AutopilotStatusState;
  staleAfterDays: typeof AUTOPILOT_STALE_AFTER_DAYS;
  checkedAt: string;
  ageHours: number | null;
  reason: string | null;
  report: AutopilotStatusReportDto | null;
}

export interface ReadAutopilotStatusOptions {
  workspaceDbPath: string;
  nowMs?: number;
  onProbeForTest?: (stage: AutopilotReadProbeStage, ctx: AutopilotReadProbeContext) => void;
}

interface InodeIdentity {
  dev: bigint;
  ino: bigint;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSafeIdOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SAFE_ID_RE.test(trimmed) || trimmed.includes('..')) {
    return null;
  }
  return trimmed;
}

function toSafeHashOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SAFE_HEX_HASH_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * `errorCode`를 닫힌 화이트리스트 집합(`ALLOWED_ERROR_CODE_SET`)으로 엄격 정규화한다.
 * - `null`/`undefined`/빈 문자열 → `null`
 * - 화이트리스트 일치 → 해당 코드 반환
 * - 화이트리스트 미포함 임의 값(정규식 통과 문자열 포함) → `'UNKNOWN_ERROR_CODE'`
 */
function normalizeAllowlistedErrorCode(value: unknown): AutopilotErrorCode | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return UNKNOWN_AUTOPILOT_ERROR_CODE;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (ALLOWED_ERROR_CODE_SET.has(trimmed)) {
    return trimmed as AutopilotErrorCode;
  }
  return UNKNOWN_AUTOPILOT_ERROR_CODE;
}

function normalizeAllowlistedPromotionReason(value: unknown): AutopilotPromotionReason | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (ALLOWED_PROMOTION_REJECTION_SET.has(trimmed)) {
    return trimmed as AutopilotPromotionReason;
  }
  return null;
}

function toFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toSafeNonNegIntOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function verifyDirInode(dirPath: string, expected: InodeIdentity): boolean {
  try {
    const st = lstatSync(dirPath, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
    return st.dev === expected.dev && st.ino === expected.ino;
  } catch {
    return false;
  }
}

function verifyParentLineage(
  absParentDir: string,
  realParentDir: string,
  expectedParent: InodeIdentity,
): boolean {
  if (!verifyDirInode(absParentDir, expectedParent)) {
    return false;
  }
  if (!verifyDirInode(realParentDir, expectedParent)) {
    return false;
  }
  try {
    return realpathSync(absParentDir) === realParentDir;
  } catch {
    return false;
  }
}

function verifyFilePathInode(filePath: string, expected: InodeIdentity): boolean {
  try {
    const st = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return false;
    }
    return st.dev === expected.dev && st.ino === expected.ino;
  } catch {
    return false;
  }
}

function getErrnoCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return '';
}

/**
 * 닫힌 화이트리스트 코드에 매핑된 고정 한국어 템플릿만 조합해 안전한 요약 문장을 조립한다.
 * 리포트 JSON의 임의 문자열은 단 1바이트도 보간하지 않는다.
 */
function buildStructuredSummaryMessage(input: {
  status: AutopilotReportStatus;
  datasetReason: AutopilotDatasetReason | null;
  errorCode: AutopilotErrorCode | null;
  step2SkippedReason: AutopilotStep2SkippedReason | null;
  dryRun: boolean;
  observedReadiness: {
    tradingDays: number;
    requiredForResearch: number;
    requiredForPromotion: number;
  } | null;
}): string {
  const parts: string[] = [STATUS_SUMMARY_LABELS[input.status]];
  if (input.dryRun && input.status !== 'DRY_RUN_OK') {
    parts.push('사전 점검 모드');
  }
  if (input.datasetReason) {
    parts.push(DATASET_REASON_SUMMARY_LABELS[input.datasetReason]);
  }
  if (input.observedReadiness) {
    parts.push(
      `관측 일봉 ${input.observedReadiness.tradingDays}일 (연구 ${input.observedReadiness.requiredForResearch}일 · 승격 ${input.observedReadiness.requiredForPromotion}일)`,
    );
  }
  if (input.step2SkippedReason) {
    parts.push(STEP2_SKIPPED_SUMMARY_LABELS[input.step2SkippedReason]);
  }
  if (input.errorCode) {
    parts.push(
      input.errorCode === UNKNOWN_AUTOPILOT_ERROR_CODE
        ? '미분류 오류 코드'
        : `오류 코드 ${input.errorCode}`,
    );
  }
  return parts.join(' · ');
}

interface HardenedFileReadResult {
  kind: 'ok' | 'missing' | 'error';
  reason: string | null;
  content: string | null;
}

/**
 * 단일 fd 하드닝 절차로 자동화 리포트 JSON을 정확히 1 MiB 한도 내에서 읽는다.
 */
function readHardenedAutopilotReportFile(
  workspaceDbPath: string,
  onProbeForTest?: (stage: AutopilotReadProbeStage, ctx: AutopilotReadProbeContext) => void,
): HardenedFileReadResult {
  const absWorkspace = path.resolve(workspaceDbPath);
  const absParentDir = path.dirname(absWorkspace);

  let parentStat;
  try {
    parentStat = lstatSync(absParentDir, { bigint: true, throwIfNoEntry: false });
  } catch (err) {
    const code = getErrnoCode(err);
    return {
      kind: 'error',
      reason: code === 'EACCES' || code === 'EPERM' ? 'PERMISSION_DENIED' : 'PARENT_STAT_FAILED',
      content: null,
    };
  }
  if (!parentStat) {
    return { kind: 'missing', reason: 'REPORT_NOT_FOUND', content: null };
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return { kind: 'error', reason: 'UNSAFE_PARENT_DIR', content: null };
  }
  const parentIdentity: InodeIdentity = { dev: parentStat.dev, ino: parentStat.ino };

  let realParentDir: string;
  try {
    realParentDir = realpathSync(absParentDir);
  } catch {
    return { kind: 'error', reason: 'UNSAFE_PARENT_DIR', content: null };
  }
  if (!verifyParentLineage(absParentDir, realParentDir, parentIdentity)) {
    return { kind: 'error', reason: 'UNSAFE_PARENT_DIR', content: null };
  }

  const filePath = path.join(realParentDir, AUTOPILOT_REPORT_FILENAME);
  if (path.dirname(filePath) !== realParentDir) {
    return { kind: 'error', reason: 'UNSAFE_REPORT_PATH', content: null };
  }
  const probeCtx: AutopilotReadProbeContext = { parentDir: realParentDir, filePath };

  // ① 열기 전 lstatSync로 심볼릭 링크·비정규 파일·크기 초과 선차단 + (dev, ino) 기록
  let preStat;
  try {
    preStat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch (err) {
    const code = getErrnoCode(err);
    return {
      kind: 'error',
      reason: code === 'EACCES' || code === 'EPERM' ? 'PERMISSION_DENIED' : 'STAT_FAILED',
      content: null,
    };
  }

  if (!preStat) {
    if (!verifyParentLineage(absParentDir, realParentDir, parentIdentity)) {
      return { kind: 'error', reason: 'PARENT_DIR_CHANGED', content: null };
    }
    return { kind: 'missing', reason: 'REPORT_NOT_FOUND', content: null };
  }
  if (preStat.isSymbolicLink()) {
    return { kind: 'error', reason: 'SYMLINK_REJECTED', content: null };
  }
  if (!preStat.isFile()) {
    return { kind: 'error', reason: 'NON_REGULAR_FILE', content: null };
  }
  if (preStat.size < 0n || preStat.size > BigInt(AUTOPILOT_REPORT_MAX_BYTES)) {
    return { kind: 'error', reason: 'REPORT_TOO_LARGE', content: null };
  }

  const fileIdentity: InodeIdentity = { dev: preStat.dev, ino: preStat.ino };
  onProbeForTest?.('before_open', probeCtx);

  // ② O_RDONLY | O_NOFOLLOW | O_NONBLOCK 단일 fd 열기
  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' && verifyParentLineage(absParentDir, realParentDir, parentIdentity)) {
      return { kind: 'missing', reason: 'REPORT_NOT_FOUND', content: null };
    }
    if (code === 'ELOOP') {
      return { kind: 'error', reason: 'SYMLINK_REJECTED', content: null };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return { kind: 'error', reason: 'PERMISSION_DENIED', content: null };
    }
    return { kind: 'error', reason: 'OPEN_FAILED', content: null };
  }

  let closed = false;
  const closeFdOnce = (): void => {
    if (closed) return;
    closed = true;
    try {
      closeSync(fd);
    } catch {
      // 닫기 예외 무시
    }
  };

  let rawText: string;
  try {
    // ③ fstatSync(fd)로 정규 파일·크기 <= 1 MiB·(dev, ino) 일치 재검증
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      closeFdOnce();
      return { kind: 'error', reason: 'NON_REGULAR_FILE', content: null };
    }
    if (fdStat.size < 0n || fdStat.size > BigInt(AUTOPILOT_REPORT_MAX_BYTES)) {
      closeFdOnce();
      return { kind: 'error', reason: 'REPORT_TOO_LARGE', content: null };
    }
    if (fdStat.dev !== fileIdentity.dev || fdStat.ino !== fileIdentity.ino) {
      closeFdOnce();
      return { kind: 'error', reason: 'FILE_CHANGED_DURING_READ', content: null };
    }

    onProbeForTest?.('after_open', probeCtx);

    if (
      !verifyParentLineage(absParentDir, realParentDir, parentIdentity) ||
      !verifyFilePathInode(filePath, fileIdentity)
    ) {
      closeFdOnce();
      return { kind: 'error', reason: 'FILE_CHANGED_DURING_READ', content: null };
    }

    // ④ readSync 남은 바이트를 정확히 MAX_BYTES + 1 - totalRead로 제한해 1 MiB + 1바이트 초과 읽기 원천 차단
    const maxReadableBytes = AUTOPILOT_REPORT_MAX_BYTES + 1;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (totalRead < maxReadableBytes) {
      const toRead = Math.min(READ_CHUNK_BYTES, maxReadableBytes - totalRead);
      const n = readSync(fd, scratch, 0, toRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > AUTOPILOT_REPORT_MAX_BYTES) {
        scratch.fill(0);
        for (const c of chunks) c.fill(0);
        closeFdOnce();
        return { kind: 'error', reason: 'REPORT_TOO_LARGE', content: null };
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    scratch.fill(0);

    // ⑤-a 닫기 전 fstatSync(fd) 및 lstatSync(filePath) (dev, ino) 재대조
    onProbeForTest?.('after_read', probeCtx);
    const postReadFdStat = fstatSync(fd, { bigint: true });
    if (
      !postReadFdStat.isFile() ||
      postReadFdStat.dev !== fileIdentity.dev ||
      postReadFdStat.ino !== fileIdentity.ino ||
      !verifyParentLineage(absParentDir, realParentDir, parentIdentity) ||
      !verifyFilePathInode(filePath, fileIdentity)
    ) {
      for (const c of chunks) c.fill(0);
      closeFdOnce();
      return { kind: 'error', reason: 'FILE_CHANGED_DURING_READ', content: null };
    }

    rawText = totalRead === 0 ? '' : Buffer.concat(chunks, totalRead).toString('utf8');
  } catch {
    closeFdOnce();
    return { kind: 'error', reason: 'READ_FAILED', content: null };
  } finally {
    closeFdOnce();
  }

  // ⑤-b 닫기 후 lstatSync(filePath) 및 상위 디렉터리 (dev, ino) 최종 재대조
  onProbeForTest?.('after_close', probeCtx);
  if (
    !verifyParentLineage(absParentDir, realParentDir, parentIdentity) ||
    !verifyFilePathInode(filePath, fileIdentity)
  ) {
    return { kind: 'error', reason: 'FILE_CHANGED_DURING_READ', content: null };
  }

  return { kind: 'ok', reason: null, content: rawText };
}

/**
 * 독립 엄격 스키마(`research-autopilot-report/1`)를 검증하고 닫힌 화이트리스트 필드만 추출한다.
 */
function parseAndValidateAutopilotReport(
  raw: Record<string, unknown>,
): { report: AutopilotStatusReportDto; generatedAtMs: number } | null {
  if (raw.schemaVersion !== AUTOPILOT_REPORT_SCHEMA_VERSION) {
    return null;
  }

  const weekKey = typeof raw.weekKey === 'string' ? raw.weekKey.trim() : '';
  if (!WEEK_KEY_RE.test(weekKey)) {
    return null;
  }

  const generatedAt = typeof raw.generatedAt === 'string' ? raw.generatedAt.trim() : '';
  const generatedAtMs = Date.parse(generatedAt);
  if (!SAFE_ISO_TIME_RE.test(generatedAt) || !Number.isFinite(generatedAtMs)) {
    return null;
  }

  const statusRaw = typeof raw.status === 'string' ? raw.status.trim() : '';
  if (!ALLOWED_STATUS_SET.has(statusRaw)) {
    return null;
  }
  const status = statusRaw as AutopilotReportStatus;

  const budgetRaw = typeof raw.budget === 'string' ? raw.budget.trim() : '';
  if (!ALLOWED_BUDGETS.has(budgetRaw)) {
    return null;
  }
  const budget = budgetRaw as 'quick' | 'standard';

  if (typeof raw.dryRun !== 'boolean') {
    return null;
  }
  if (
    typeof raw.exitCode !== 'number' ||
    !Number.isSafeInteger(raw.exitCode) ||
    raw.exitCode < 0 ||
    raw.exitCode > 255
  ) {
    return null;
  }

  let datasetId: 'synthetic-regime-benchmark' | 'observed-daily-local' | null = null;
  if (raw.datasetId !== null && raw.datasetId !== undefined) {
    if (typeof raw.datasetId !== 'string' || !ALLOWED_DATASET_IDS.has(raw.datasetId)) {
      return null;
    }
    datasetId = raw.datasetId as 'synthetic-regime-benchmark' | 'observed-daily-local';
  }

  const datasetReasonRaw = typeof raw.datasetReason === 'string' ? raw.datasetReason.trim() : '';
  const datasetReason: AutopilotDatasetReason | null = ALLOWED_DATASET_REASON_SET.has(
    datasetReasonRaw,
  )
    ? (datasetReasonRaw as AutopilotDatasetReason)
    : null;

  const errorCode = normalizeAllowlistedErrorCode(raw.errorCode);

  const step2Raw =
    typeof raw.step2SkippedReason === 'string' ? raw.step2SkippedReason.trim() : '';
  const step2SkippedReason: AutopilotStep2SkippedReason | null = ALLOWED_STEP2_SKIPPED_SET.has(
    step2Raw,
  )
    ? (step2Raw as AutopilotStep2SkippedReason)
    : null;

  let observedReadiness: AutopilotStatusReportDto['observedReadiness'] = null;
  if (raw.observedReadiness !== null && raw.observedReadiness !== undefined) {
    if (!isPlainRecord(raw.observedReadiness)) {
      return null;
    }
    const tradingDays = toSafeNonNegIntOrNull(raw.observedReadiness.tradingDays);
    const requiredForResearch = toSafeNonNegIntOrNull(raw.observedReadiness.requiredForResearch);
    const requiredForPromotion = toSafeNonNegIntOrNull(raw.observedReadiness.requiredForPromotion);
    if (tradingDays === null || requiredForResearch === null || requiredForPromotion === null) {
      return null;
    }
    observedReadiness = { tradingDays, requiredForResearch, requiredForPromotion };
  }

  const actualTrialsDelta = toSafeNonNegIntOrNull(raw.actualTrialsDelta);
  const nCumulativeBefore = toSafeNonNegIntOrNull(raw.nCumulativeBefore);
  const nCumulativeAfter = toSafeNonNegIntOrNull(raw.nCumulativeAfter);

  const runIdsRaw = isPlainRecord(raw.runIds) ? raw.runIds : null;
  const runIds = {
    evolution: runIdsRaw ? toSafeIdOrNull(runIdsRaw.evolution) : null,
    guardrailInduction: runIdsRaw ? toSafeIdOrNull(runIdsRaw.guardrailInduction) : null,
  };

  const arenaId = toSafeIdOrNull(raw.arenaId);
  const arenaReused = typeof raw.arenaReused === 'boolean' ? raw.arenaReused : false;
  const finalLedgerHash = toSafeHashOrNull(raw.finalLedgerHash);

  const champRaw = isPlainRecord(raw.championSummary) ? raw.championSummary : null;
  const championSummary = {
    evolutionGenomeId: champRaw ? toSafeIdOrNull(champRaw.evolutionGenomeId) : null,
    guardrailGenomeId: champRaw ? toSafeIdOrNull(champRaw.guardrailGenomeId) : null,
    arenaWinnerGenomeId: champRaw ? toSafeIdOrNull(champRaw.arenaWinnerGenomeId) : null,
    arenaWinnerScore: champRaw ? toFiniteNumberOrNull(champRaw.arenaWinnerScore) : null,
  };

  let candidateRegistered: AutopilotStatusReportDto['candidateRegistered'] = null;
  if (raw.candidateRegistered !== null && raw.candidateRegistered !== undefined) {
    if (!isPlainRecord(raw.candidateRegistered)) {
      return null;
    }
    const candId = toSafeIdOrNull(raw.candidateRegistered.id);
    const candGenomeId = toSafeIdOrNull(raw.candidateRegistered.genomeId);
    if (candId && candGenomeId && typeof raw.candidateRegistered.eligible === 'boolean') {
      candidateRegistered = {
        id: candId,
        genomeId: candGenomeId,
        eligible: raw.candidateRegistered.eligible,
        primaryReason: normalizeAllowlistedPromotionReason(raw.candidateRegistered.primaryReason),
        reused:
          typeof raw.candidateRegistered.reused === 'boolean'
            ? raw.candidateRegistered.reused
            : false,
      };
    }
  }

  const summaryMessage = buildStructuredSummaryMessage({
    status,
    datasetReason,
    errorCode,
    step2SkippedReason,
    dryRun: raw.dryRun,
    observedReadiness,
  });

  return {
    generatedAtMs,
    report: {
      schemaVersion: AUTOPILOT_REPORT_SCHEMA_VERSION,
      weekKey,
      generatedAt,
      status,
      summaryMessage,
      errorCode,
      datasetId,
      datasetReason,
      budget,
      dryRun: raw.dryRun,
      exitCode: raw.exitCode,
      observedReadiness,
      actualTrialsDelta,
      nCumulativeBefore,
      nCumulativeAfter,
      step2SkippedReason,
      runIds,
      arenaId,
      arenaReused,
      finalLedgerHash,
      championSummary,
      candidateRegistered,
    },
  };
}

/**
 * 워크스페이스 DB(`store.path`) 디렉터리의 `research-autopilot-latest.json`을 읽기 전용으로 조회한다.
 * (`STOCK_DB` 커스텀 경로를 사용하면 기본 `.local/research-autopilot-latest.json`이 아닌 해당 DB 디렉터리를 조회한다.)
 */
export function readAutopilotStatus(options: ReadAutopilotStatusOptions): AutopilotStatusResponse {
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const checkedAt = new Date(nowMs).toISOString();

  const rawWsPath = typeof options.workspaceDbPath === 'string' ? options.workspaceDbPath.trim() : '';
  if (rawWsPath.length === 0 || rawWsPath === ':memory:') {
    return {
      state: 'missing',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'IN_MEMORY_WORKSPACE',
      report: null,
    };
  }

  const fileRes = readHardenedAutopilotReportFile(rawWsPath, options.onProbeForTest);
  if (fileRes.kind === 'missing') {
    return {
      state: 'missing',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: fileRes.reason,
      report: null,
    };
  }
  if (fileRes.kind === 'error' || fileRes.content === null) {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: fileRes.reason ?? 'READ_FAILED',
      report: null,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(fileRes.content);
  } catch {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'INVALID_JSON',
      report: null,
    };
  }

  if (!isPlainRecord(parsedJson)) {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'INVALID_SCHEMA',
      report: null,
    };
  }

  const validated = parseAndValidateAutopilotReport(parsedJson);
  if (!validated) {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'INVALID_SCHEMA',
      report: null,
    };
  }

  // 현재 시각 대비 5분 초과 미래 generatedAt 차단 (시계 조작·오염 방지)
  if (validated.generatedAtMs > nowMs + AUTOPILOT_MAX_FUTURE_SKEW_MS) {
    return {
      state: 'error',
      staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
      checkedAt,
      ageHours: null,
      reason: 'FUTURE_GENERATED_AT',
      report: null,
    };
  }

  const ageMs = nowMs - validated.generatedAtMs;
  const ageHours = Math.max(0, Number((ageMs / 3_600_000).toFixed(2)));
  const isStale = ageMs > AUTOPILOT_STALE_AFTER_MS;

  return {
    state: isStale ? 'stale' : 'ok',
    staleAfterDays: AUTOPILOT_STALE_AFTER_DAYS,
    checkedAt,
    ageHours,
    reason: isStale ? 'STALE_REPORT' : null,
    report: validated.report,
  };
}
