/**
 * 장기 수정주가·원주가 일봉 수집 CLI 공통 상수·타입·도움말·예외 정의 (`scripts/sync-adjusted-daily/types.ts`).
 * - 순수 상수·타입·예외 모듈(`server/*` 참조 0건, I/O 0건, Node 24 erasable TS 호환).
 */
import type { DailyPrice } from '../../shared/market-data.ts';
import {
  CORPORATE_ACTION_CROSS_CHECK_REL_TOL,
  CORPORATE_ACTION_RULE_VERSION,
  type CorporateActionCrossCheckReport,
  type CorporateActionEventRecord,
  type CorporateActionSymbolCrossCheckSummary,
} from '../../shared/quant/corporate-actions.ts';

/** 기본 로컬 연구/일봉 백엔드 포트(이 포트 미만은 프론트엔드 포트 포함 전부 차단). */
export const DEFAULT_BACKEND_PORT = 4304;
export const DEFAULT_BASE_URL = `http://127.0.0.1:${DEFAULT_BACKEND_PORT}`;
export const DEFAULT_REFERENCE_CODE = '069500';
export const DEFAULT_SYNC_CODES = [
  '069500',
  '229200',
  '005930',
  '000660',
  '005380',
  '009150',
  '035420',
  '035720',
  '036930',
  '247540',
] as const;

export const DEFAULT_YEARS = 4;
export const MIN_STANDARD_YEARS = 4;
export const MIN_SHORT_YEARS = 1;
export const MAX_YEARS = 5;
export const MAX_DAILY_RANGE_DAYS = 3660;
export const MIN_PROMOTION_TRADING_DAYS = 756;
export const MIN_PROMOTION_ASSET_COUNT = 5;
export const DEFAULT_STEP_DELAY_MS = 350;
export const MAX_STEP_DELAY_MS = 60_000;
export const DEFAULT_MAX_STEPS_PER_SYMBOL = 60;
export const MAX_STEPS_UPPER_BOUND = 500;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_KIS_LOCK_PATH = '/tmp/gon-stock03-kis-sync.lock';
export const LOCK_TTL_MS = 3_600_000;
export const NORMAL_CLOSE_BUFFER_MINUTES = 15 * 60 + 45; // 15:45 KST
export const MIDNIGHT_GUARD_MINUTES = 23 * 60 + 55; // 23:55 KST

/** 허용 `--adjustment` 수집 모드 목록. */
export const ALLOWED_SYNC_ADJUSTMENTS = ['adjusted', 'raw', 'both'] as const;
export type SyncAdjustmentMode = (typeof ALLOWED_SYNC_ADJUSTMENTS)[number];
export type SingleDailyAdjustment = 'adjusted' | 'raw';

/** 교차검증 규칙 버전 및 기본/최대 상대오차 허용치(`shared/quant/corporate-actions.ts`와 동일 계약). */
export const SYNC_CROSS_CHECK_RULE_VERSION = CORPORATE_ACTION_RULE_VERSION;
export const DEFAULT_CROSS_CHECK_TOLERANCE = CORPORATE_ACTION_CROSS_CHECK_REL_TOL;
export const MAX_CROSS_CHECK_TOLERANCE = 0.05;
export const MAX_EVENTS_JSON_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_EVENTS_PER_FILE = 500;

export const CA_SIX_DIGIT_CODE_RE = /^\d{6}$/;
export const SYMBOL_CODE_RE = /^[0-9A-Z]{6}$/;
export const YMD_RE = /^\d{8}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SAFE_JSON_BASENAME_RE = /^[A-Za-z0-9._-]+\.json$/;
export const SAFE_LOCK_BASENAME_RE = /^[A-Za-z0-9._-]+\.lock$/;

export const EX_OK = 0;
export const EX_FAIL = 1;
export const EX_USAGE = 2;
export const EX_TEMPFAIL = 75;

export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const FORBIDDEN_PATH_TOKENS = [
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
  '.db',
  '.env',
  '.git',
] as const;

/** 승격 요건 분리 고지 문구(결과 출력 필수 명시). */
export const ADJUSTED_SYNC_PROMOTION_NOTICE =
  '장기 수정주가 수집은 연구·주간 자동화 개통 목적이며, 최종 PromotionGuard 승격에는 원천 체결 증빙·조정계수 원천이 별도로 필요합니다.';

/** `--dry-run` 읽기 전용 안내 문구. */
export const ADJUSTED_SYNC_DRY_RUN_NOTE =
  '--dry-run: GET /api/research/datasets 읽기 전용 조회만 수행 (서버·클라이언트 쓰기 0건)';

/** CLI `--help` / `-h` 사용법 안내 문구. */
export const SYNC_ADJUSTED_DAILY_HELP_TEXT = [
  '장기 수정주가·원주가 일봉 수집 및 교차검증 오케스트레이터 CLI (KRX 2022~2027 다년 검증)',
  '',
  '사용법:',
  '  node --no-warnings scripts/sync-adjusted-daily.ts [옵션]',
  '  npx tsx scripts/sync-adjusted-daily.ts [옵션]',
  '  flock -n /tmp/gon-stock03-kis.lock npx tsx scripts/sync-adjusted-daily.ts [옵션]  # 표준 OS flock 래핑 운영 패턴',
  '',
  '옵션:',
  `  --base-url <url>                  로컬 백엔드 URL (기본: ${DEFAULT_BASE_URL}, 루프백 http: 포트 ${DEFAULT_BACKEND_PORT}~65535만 허용)`,
  `  --codes <csv>                     수집 종목 6자리 영숫자 CSV (기본: ${DEFAULT_SYNC_CODES.join(',')}, 069500 항상 선행; --adjustment both 시 6자리 숫자만 허용)`,
  '  --adjustment <adjusted|raw|both>  수집 주가 구분 (기본: adjusted, raw: 원주가 단독, both: 수정주가·원주가 동반 수집 + 읽기 전용 교차검증)',
  '  --events-file <path>              --adjustment both 전용 독립 공시 이벤트 JSON 파일 (<cwd> 하위 정규 .json, 순환 유도 금지·읽기 전용)',
  `  --cross-check-tolerance <num>     --adjustment both 교차검증 허용 상대오차 (기본: ${DEFAULT_CROSS_CHECK_TOLERANCE}, 범위 (0, ${MAX_CROSS_CHECK_TOLERANCE}])`,
  '  --cross-check-out <path>          --adjustment both 교차검증 관측치 JSON 저장 경로 (<cwd>/.local 하위 .json, --dry-run 시 미기록)',
  `  --years <4..5>                    --from 미지정 시 수집 연수 (기본: ${DEFAULT_YEARS}, 표준 4~5년 / --allow-short 시 1~5년; 3년은 ~730거래일로 --allow-short 필요)`,
  '  --from <YYYYMMDD>                 수집 시작일 (선택, 2022~2027 커버 범위)',
  '  --to <YYYYMMDD>                   수집 종료일 (선택, 기본: 15:45 KST 이전 직전 거래일 / 이후 당일 또는 최근 거래일)',
  `  --kis-lock-path <path>            내부 KIS 동기화 락 경로 (기본: ${DEFAULT_KIS_LOCK_PATH}, OS flock 파일과 분리된 .lock 전용)`,
  '  --autopilot-lock-path <path>      연구 자동화 상호 배제 락 경로 (기본: <cwd>/.local/research-autopilot.lock, .lock 전용)',
  `  --step-delay-ms <ms>              페이지 스텝 간 지연 ms (기본: ${DEFAULT_STEP_DELAY_MS}, 0 허용)`,
  `  --max-steps-per-symbol <n>        종목당 최대 스텝 상한 (기본: ${DEFAULT_MAX_STEPS_PER_SYMBOL})`,
  '  --allow-short                     756거래일 미만 구간 및 --years 1..3 허용 (테스트·부분 검증용, COMPLETED_PARTIAL_SCOPE 반환)',
  `  --dry-run                         ${ADJUSTED_SYNC_DRY_RUN_NOTE}`,
  '  --json                            기계 판독 JSON 리포트 출력',
  '  -h, --help                        이 도움말을 출력하고 종료 (네트워크·파일 접근 0건)',
  '',
  '종료 코드:',
  '  0   정상 완료(COMPLETED), 부분·단기 완료(COMPLETED_PARTIAL_SCOPE), DRY_RUN_OK, 락 점유 스킵(SKIPPED_LOCK_HELD), 도움말',
  '  1   일부 종목 실패 또는 승격 기준 미달(PARTIAL), 교차검증 불일치(CROSS_CHECK_MISMATCH), 기준 종목 캘린더 불일치 중단(FAILED_REFERENCE_CALENDAR_MISMATCH) 또는 실행 오류',
  '  2   CLI 옵션·보안 경계·캘린더 기간·이벤트 파일 검증 실패',
  '  75  자정 경계 중단(SKIPPED_NEAR_MIDNIGHT / ABORTED_MIDNIGHT_ROLLOVER), 장후 동기화 충돌(SKIPPED_SYNC_RUNNING), 백엔드 미기동(SKIPPED_SERVER_UNAVAILABLE)',
].join('\n');

export type SyncDailyStatus =
  | 'COMPLETED'
  | 'COMPLETED_PARTIAL_SCOPE'
  | 'PARTIAL'
  | 'CROSS_CHECK_MISMATCH'
  | 'DRY_RUN_OK'
  | 'SKIPPED_NEAR_MIDNIGHT'
  | 'ABORTED_MIDNIGHT_ROLLOVER'
  | 'SKIPPED_LOCK_HELD'
  | 'SKIPPED_SYNC_RUNNING'
  | 'SKIPPED_SERVER_UNAVAILABLE'
  | 'FAILED_REFERENCE_CALENDAR_MISMATCH'
  | 'FAILED_REFERENCE_COLLECTION'
  | 'FAILED';

export interface SyncDailyCliOptions {
  help: boolean;
  baseUrl: string;
  codes: string[];
  adjustment: SyncAdjustmentMode;
  eventsFile: string | null;
  crossCheckTolerance: number;
  crossCheckOutPath: string | null;
  years: number;
  from: string;
  to: string;
  captureDate: string;
  expectedDates: string[];
  kisLockPath: string;
  autopilotLockPath: string;
  stepDelayMs: number;
  maxStepsPerSymbol: number;
  allowShort: boolean;
  dryRun: boolean;
  json: boolean;
  cwd: string;
  requestTimeoutMs?: number;
  now?: () => Date;
}

export interface ObservedDatasetSnapshot {
  id: string;
  datasetKind: string;
  available: boolean;
  promotable: boolean;
  tradingDays: number;
  assetCount: number;
  datasetSha: string | null;
  sufficiencyStatus: string;
}

export interface SymbolSyncResult {
  code: string;
  adjustment: SingleDailyAdjustment;
  runId: string;
  isReference: boolean;
  status: 'passed' | 'failed';
  qualityState: string;
  coverageComplete: boolean;
  barsCount: number;
  pages: number;
  error: string | null;
}

export interface ReferenceCalendarCheckResult {
  code: string;
  adjustment: SingleDailyAdjustment;
  runId: string;
  verified: boolean;
  qualityState: string;
  expectedCount: number;
  barsCount: number;
  mismatch: string[];
  source: string;
}

/** 종목별 원주가·수정주가 교차검증 요약(날짜 불일치 탐지 포함). */
export interface SyncDailySymbolCrossCheckSummary extends CorporateActionSymbolCrossCheckSummary {
  unmatchedDateCount: number;
  missingRawDates: string[];
  missingAdjustedDates: string[];
}

/** 부분 수집 실패로 교차검증 대상에서 제외된 종목 정보. */
export interface SyncDailyIncompleteCollectionSymbol {
  code: string;
  missingAdjustments: SingleDailyAdjustment[];
}

/** 교차검증 미통과 구조화 사유(수집 실패·빈 시계열·정상 데이터 간 불일치를 명확히 구분). */
export type SyncDailyCrossCheckFailureReason =
  | 'COLLECTION_INCOMPLETE'
  | 'PRICE_OR_DATE_MISMATCH'
  | 'BOTH'
  | 'EMPTY_SERIES';

/** 동반 수집 읽기 전용 교차검증 리포트(순환 유도 0건 · 원장 자동 수정 금지). */
export interface SyncDailyCrossCheckReport extends Omit<CorporateActionCrossCheckReport, 'symbolSummaries'> {
  eventsSource: 'empty_baseline' | 'events_file';
  eventsFile: string | null;
  eventsCount: number;
  totalUnmatchedDates: number;
  skippedIncompleteSymbols: SyncDailyIncompleteCollectionSymbol[];
  failureReason: SyncDailyCrossCheckFailureReason | null;
  symbolSummaries: SyncDailySymbolCrossCheckSummary[];
}

/** `scripts/import-corporate-actions.ts`의 `crossCheck` 블록과 1:1 호환되는 내보내기 JSON 구조. */
export interface ExportedCrossCheckPayload {
  asOf: string;
  tolerance: number;
  symbols: Array<{
    code: string;
    observations: Array<{
      date: string;
      rawClose: number;
      adjustedClose: number;
    }>;
  }>;
}

export interface CrossCheckDailyBarsSeriesInput {
  code: string;
  adjustedBars: readonly DailyPrice[];
  rawBars: readonly DailyPrice[];
}

export interface CrossCheckDailyBarsInput {
  asOf: string;
  tolerance?: number;
  events?: readonly CorporateActionEventRecord[];
  eventsFile?: string | null;
  series: readonly CrossCheckDailyBarsSeriesInput[];
}

export interface SyncDailyReport {
  schemaVersion: 'sync-adjusted-daily-report/1';
  generatedAt: string;
  baseUrl: string;
  adjustment: SyncAdjustmentMode;
  status: SyncDailyStatus;
  promotionReady: boolean;
  detail: string;
  promotionNotice: string;
  dryRun: boolean;
  from: string;
  to: string;
  captureDate: string;
  years: number;
  calendarSource: string;
  calendarVersion: string;
  calendarSha256: string;
  expectedTradingDays: number;
  referenceCode: string;
  codes: string[];
  syncRunning: boolean | null;
  referenceCalendarCheck: ReferenceCalendarCheckResult | null;
  referenceRawCalendarCheck: ReferenceCalendarCheckResult | null;
  symbols: SymbolSyncResult[];
  crossCheck: SyncDailyCrossCheckReport | null;
  crossCheckOutPath: string | null;
  observedBefore: ObservedDatasetSnapshot | null;
  observedAfter: ObservedDatasetSnapshot | null;
  notes: string[];
  errorCode: string | null;
  errorMessage: string | null;
  exitCode: number;
}

export interface KstClockParts {
  ymd: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  totalMinutes: number;
}

export type MidnightSafetyCheckResult =
  | { ok: true }
  | {
      ok: false;
      status: 'ABORTED_MIDNIGHT_ROLLOVER' | 'SKIPPED_NEAR_MIDNIGHT';
      exitCode: number;
      reason: string;
    };

/** CLI 인자·보안·기간 검증 예외. */
export class SyncDailyCliError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode = EX_USAGE) {
    super(message);
    this.name = 'SyncDailyCliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** HTTP 로컬 API 클라이언트 예외. */
export class DailyApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly isConnectionError: boolean;

  constructor(status: number, code: string, message: string, isConnectionError = false) {
    super(message);
    this.name = 'DailyApiClientError';
    this.status = status;
    this.code = code;
    this.isConnectionError = isConnectionError;
  }
}

/** 자정 경계·롤오버 감지 시 전체 수집 루프를 즉시 중단하기 위한 내부 제어 예외. */
export class AbortSyncLoopError extends Error {
  readonly status: 'SKIPPED_NEAR_MIDNIGHT' | 'ABORTED_MIDNIGHT_ROLLOVER';
  readonly exitCode: number;

  constructor(
    status: 'SKIPPED_NEAR_MIDNIGHT' | 'ABORTED_MIDNIGHT_ROLLOVER',
    message: string,
    exitCode = EX_TEMPFAIL,
  ) {
    super(message);
    this.name = 'AbortSyncLoopError';
    this.status = status;
    this.exitCode = exitCode;
  }
}
