/**
 * 장기 수정주가 일봉 수집 오케스트레이터 CLI (`scripts/sync-adjusted-daily.ts`).
 * - 2022~2026 공식 KRX 거래일 스냅샷과 `069500` 양방향 선검증을 거쳐 수정주가 일봉을 안전·순차 수집한다.
 * - 로컬 백엔드 일봉 수집·동기화 조회·데이터셋 조회 화이트리스트 경로만 호출하며 주문·매매 경로를 일절 호출하지 않는다.
 * - Node 24 네이티브 erasable TypeScript 및 `npx tsx` 양쪽 실행을 지원한다.
 * - 허용 Node 내장 모듈: `node:crypto`, `node:fs`, `node:fs/promises`, `node:net`(`createServer` 로컬 소켓 뮤텍스 전용), `node:path`, `node:url`.
 * - 허용 저장소 내부 유틸: `../shared/krx-calendar.ts`, `../shared/market-data.ts` (`server/*` 값 import 0건).
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KRX_HISTORICAL_CALENDAR_SHA256,
  KRX_HISTORICAL_CALENDAR_VERSION,
  KRX_HISTORICAL_MAX_YEAR,
  KRX_HISTORICAL_MIN_YEAR,
  calendarSource,
  isHistoricalCalendarYearCovered,
  isKrxHistoricalTradingDay,
  krxHistoricalTradingDates,
  krxSessionNotice,
  verifyHistoricalCalendar,
} from '../shared/krx-calendar.ts';
import { addDays, type DailyPrice, type DailyRun } from '../shared/market-data.ts';

/** 기본 로컬 연구/일봉 백엔드 포트(이 포트 미만은 프론트엔드 포트 포함 전부 차단). */
const DEFAULT_BACKEND_PORT = 4304;
const DEFAULT_BASE_URL = `http://127.0.0.1:${DEFAULT_BACKEND_PORT}`;
const DEFAULT_REFERENCE_CODE = '069500';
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

const DEFAULT_YEARS = 4;
const MIN_STANDARD_YEARS = 4;
const MIN_SHORT_YEARS = 1;
const MAX_YEARS = 5;
const MAX_DAILY_RANGE_DAYS = 3660;
const MIN_PROMOTION_TRADING_DAYS = 756;
const MIN_PROMOTION_ASSET_COUNT = 5;
const DEFAULT_STEP_DELAY_MS = 350;
const MAX_STEP_DELAY_MS = 60_000;
const DEFAULT_MAX_STEPS_PER_SYMBOL = 60;
const MAX_STEPS_UPPER_BOUND = 500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_KIS_LOCK_PATH = '/tmp/gon-stock03-kis-sync.lock';
const LOCK_TTL_MS = 3_600_000;
const NORMAL_CLOSE_BUFFER_MINUTES = 15 * 60 + 45; // 15:45 KST
const MIDNIGHT_GUARD_MINUTES = 23 * 60 + 55; // 23:55 KST

const EX_OK = 0;
const EX_FAIL = 1;
const EX_USAGE = 2;
const EX_TEMPFAIL = 75;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SYMBOL_CODE_RE = /^[0-9A-Z]{6}$/;
const YMD_RE = /^\d{8}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_LOCK_BASENAME_RE = /^[A-Za-z0-9._-]+\.lock$/;
const FORBIDDEN_PATH_TOKENS = [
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
  '장기 수정주가 일봉 수집 오케스트레이터 CLI (KRX 2022~2026 다년 검증)',
  '',
  '사용법:',
  '  node --no-warnings scripts/sync-adjusted-daily.ts [옵션]',
  '  npx tsx scripts/sync-adjusted-daily.ts [옵션]',
  '  flock -n /tmp/gon-stock03-kis.lock npx tsx scripts/sync-adjusted-daily.ts [옵션]  # 표준 OS flock 래핑 운영 패턴',
  '',
  '옵션:',
  `  --base-url <url>                  로컬 백엔드 URL (기본: ${DEFAULT_BASE_URL}, 루프백 http: 포트 ${DEFAULT_BACKEND_PORT}~65535만 허용)`,
  `  --codes <csv>                     수집 종목 6자리 영숫자 CSV (기본: ${DEFAULT_SYNC_CODES.join(',')}, 069500 항상 선행)`,
  `  --years <4..5>                    --from 미지정 시 수집 연수 (기본: ${DEFAULT_YEARS}, 표준 4~5년 / --allow-short 시 1~5년; 3년은 ~730거래일로 --allow-short 필요)`,
  '  --from <YYYYMMDD>                 수집 시작일 (선택, 2022~2026 커버 범위)',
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
  '  1   일부 종목 실패 또는 승격 기준 미달(PARTIAL), 기준 종목 캘린더 불일치 중단(FAILED_REFERENCE_CALENDAR_MISMATCH) 또는 실행 오류',
  '  2   CLI 옵션·보안 경계·캘린더 기간 검증 실패',
  '  75  자정 경계 중단(SKIPPED_NEAR_MIDNIGHT / ABORTED_MIDNIGHT_ROLLOVER), 장후 동기화 충돌(SKIPPED_SYNC_RUNNING), 백엔드 미기동(SKIPPED_SERVER_UNAVAILABLE)',
].join('\n');

export type SyncDailyStatus =
  | 'COMPLETED'
  | 'COMPLETED_PARTIAL_SCOPE'
  | 'PARTIAL'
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
  runId: string;
  verified: boolean;
  qualityState: string;
  expectedCount: number;
  barsCount: number;
  mismatch: string[];
  source: string;
}

export interface SyncDailyReport {
  schemaVersion: 'sync-adjusted-daily-report/1';
  generatedAt: string;
  baseUrl: string;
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
  symbols: SymbolSyncResult[];
  observedBefore: ObservedDatasetSnapshot | null;
  observedAfter: ObservedDatasetSnapshot | null;
  notes: string[];
  errorCode: string | null;
  errorMessage: string | null;
  exitCode: number;
}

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
class DailyApiClientError extends Error {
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
class AbortSyncLoopError extends Error {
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

interface KstClockParts {
  ymd: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  totalMinutes: number;
}

/** 지정 시각을 `Asia/Seoul` KST 연/월/일/시/분으로 분해한다. */
export function getKstClockParts(date: Date = new Date()): KstClockParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const yearStr = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const monthStr = parts.find((p) => p.type === 'month')?.value ?? '01';
  const dayStr = parts.find((p) => p.type === 'day')?.value ?? '01';
  const rawHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');

  return {
    ymd: `${yearStr}${monthStr}${dayStr}`,
    year: Number(yearStr),
    month: Number(monthStr),
    day: Number(dayStr),
    hour,
    minute,
    totalMinutes: hour * 60 + minute,
  };
}

/** 서울 시각이 23:55 KST 이상(자정 경계 captureDate 롤오버 위험 구간)인지 반환한다. */
export function isNearKstMidnight(date: Date = new Date()): boolean {
  return getKstClockParts(date).totalMinutes >= MIDNIGHT_GUARD_MINUTES;
}

export type MidnightSafetyCheckResult =
  | { ok: true }
  | {
      ok: false;
      status: 'ABORTED_MIDNIGHT_ROLLOVER' | 'SKIPPED_NEAR_MIDNIGHT';
      exitCode: number;
      reason: string;
    };

/**
 * 실행 진입·매 종목 시작 POST·매 step POST 직전 KST 자정 경계(23:55) 및 captureDate 롤오버를 검사한다.
 */
export function checkMidnightSafety(
  nowFn: () => Date,
  runCaptureDate: string,
): MidnightSafetyCheckResult {
  const current = getKstClockParts(nowFn());
  if (current.ymd !== runCaptureDate) {
    return {
      ok: false,
      status: 'ABORTED_MIDNIGHT_ROLLOVER',
      exitCode: EX_TEMPFAIL,
      reason: `서울 날짜가 수집 기준일(${runCaptureDate})에서 ${current.ymd}로 변경되어 captureDate 롤오버 방지를 위해 즉시 중단합니다(종료 코드 ${EX_TEMPFAIL}).`,
    };
  }
  if (current.hour === 23 && current.minute >= 55) {
    return {
      ok: false,
      status: 'SKIPPED_NEAR_MIDNIGHT',
      exitCode: EX_TEMPFAIL,
      reason: `서울 시각이 ${String(current.hour).padStart(2, '0')}:${String(current.minute).padStart(2, '0')} KST(23:55 KST 이상)이므로 captureDate 롤오버 방지를 위해 즉시 중단합니다(종료 코드 ${EX_TEMPFAIL}).`,
    };
  }
  return { ok: true };
}

/** `YYYYMMDD` 문자열이 실제 유효한 달력 날짜인지 엄격 검사한다. */
export function isValidYmd(value: string): boolean {
  if (!YMD_RE.test(value)) return false;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === iso;
}

function diffDaysInclusive(from: string, to: string): number {
  const fromIso = `${from.slice(0, 4)}-${from.slice(4, 6)}-${from.slice(6, 8)}`;
  const toIso = `${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6, 8)}`;
  return Math.floor((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000) + 1;
}

function subtractCalendarYearsYmd(ymd: string, years: number): string {
  const targetYear = Number(ymd.slice(0, 4)) - years;
  const month = Number(ymd.slice(4, 6));
  const day = Number(ymd.slice(6, 8));
  const lastDayOfMonth = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfMonth);
  return (
    String(targetYear).padStart(4, '0') +
    String(month).padStart(2, '0') +
    String(clampedDay).padStart(2, '0')
  );
}

function closeBufferMinutesForDay(ymd: string): number {
  const notice = krxSessionNotice(ymd);
  if (!notice) return NORMAL_CLOSE_BUFFER_MINUTES;
  const [hStr, mStr] = notice.close.split(':');
  const closeMinutes = Number(hStr) * 60 + Number(mStr);
  if (!Number.isFinite(closeMinutes)) return NORMAL_CLOSE_BUFFER_MINUTES;
  return Math.max(NORMAL_CLOSE_BUFFER_MINUTES, closeMinutes + 15);
}

/**
 * `--to` 미지정 시 서울 현재 시각 기준 기본 종료 KRX 거래일을 산출한다.
 * - 당일이 KRX 거래일이고 `15:45 KST`(또는 특별장 마감 +15분) 이후면 당일,
 *   그 이전이거나 휴장일이면 직전/최근 KRX 거래일을 반환한다.
 */
export function resolveDefaultTargetToDate(now: Date = new Date()): string {
  const kst = getKstClockParts(now);
  let cursor = kst.ymd;
  if (isKrxHistoricalTradingDay(cursor) && kst.totalMinutes >= closeBufferMinutesForDay(cursor)) {
    return cursor;
  }
  for (let step = 0; step < 30; step += 1) {
    cursor = addDays(cursor, -1);
    if (isKrxHistoricalTradingDay(cursor)) {
      return cursor;
    }
  }
  throw new SyncDailyCliError(
    'UNCOVERED_CALENDAR_YEAR',
    `현재 서울 일자(${kst.ymd}) 기준 ${KRX_HISTORICAL_MIN_YEAR}~${KRX_HISTORICAL_MAX_YEAR} KRX 거래일을 산출할 수 없습니다. --to를 명시하거나 캘린더 스냅샷을 갱신하세요.`,
  );
}

/**
 * `--from` 미지정 시 `to` 기준 `years`년 전의 첫 2022+ 커버 날짜를 산출한다(최대 3660일 제한 준수).
 */
export function resolveDefaultFromDate(to: string, years: number): string {
  const minCovered = `${KRX_HISTORICAL_MIN_YEAR}0101`;
  const maxSpanStart = addDays(to, -(MAX_DAILY_RANGE_DAYS - 1));
  let candidate = subtractCalendarYearsYmd(to, years);
  if (candidate < minCovered) candidate = minCovered;
  if (candidate < maxSpanStart) candidate = maxSpanStart;
  if (candidate > to) candidate = to;
  return candidate;
}

/**
 * 동일 조건(종목·기간·조정구분·서울 수집일) 재실행 시 멱등 재개를 보장하는 결정론 RFC 4122 UUID를 생성한다.
 */
export function buildDeterministicUuid(...parts: readonly string[]): string {
  const digest = createHash('sha256').update(parts.join('\0')).digest();
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 로컬 백엔드 기본 URL을 SSRF·비루프백·프론트엔드 및 하위 포트·경로/쿼리 주입으로부터 엄격 검증한다.
 */
export function validateLoopbackDailyBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SyncDailyCliError('INVALID_BASE_URL', `유효하지 않은 --base-url 형식입니다: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:') {
    throw new SyncDailyCliError(
      'FORBIDDEN_PROTOCOL',
      `--base-url은 http: 프로토콜만 허용됩니다(입력: ${parsed.protocol}).`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SyncDailyCliError('FORBIDDEN_CREDENTIALS', '--base-url에 자격증명을 포함할 수 없습니다.');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new SyncDailyCliError(
      'FORBIDDEN_HOST',
      `--base-url은 로컬 루프백 호스트(127.0.0.1, localhost, ::1)만 허용됩니다(입력: ${parsed.hostname}).`,
    );
  }
  if (!parsed.port || !/^\d+$/.test(parsed.port)) {
    throw new SyncDailyCliError(
      'INVALID_PORT',
      `--base-url에는 명시적 루프백 포트(${DEFAULT_BACKEND_PORT}~65535)가 필요합니다.`,
    );
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < DEFAULT_BACKEND_PORT || port > 65535) {
    throw new SyncDailyCliError(
      'FORBIDDEN_PORT',
      `프론트엔드 포트를 포함한 하위 포트는 금지됩니다(허용 백엔드 포트 범위: ${DEFAULT_BACKEND_PORT}~65535, 입력: ${port}).`,
    );
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    throw new SyncDailyCliError(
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

const ALLOWED_DAILY_ENDPOINT_RULES: readonly EndpointRule[] = [
  { method: 'GET', pattern: /^\/api\/data\/sync$/ },
  { method: 'GET', pattern: /^\/api\/data\/daily$/, allowLimitQuery: true },
  {
    method: 'GET',
    pattern: /^\/api\/data\/daily\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  },
  { method: 'GET', pattern: /^\/api\/research\/datasets$/ },
  { method: 'POST', pattern: /^\/api\/data\/daily$/ },
  { method: 'POST', pattern: /^\/api\/data\/daily\/step$/ },
];

/**
 * 요청 메서드와 경로가 장기 수정주가 수집 화이트리스트에 정확히 부합하는지 검증한다.
 */
export function assertAllowedDailyEndpoint(method: 'GET' | 'POST', pathWithQuery: string): string {
  if (
    !pathWithQuery.startsWith('/api/data/') &&
    pathWithQuery !== '/api/research/datasets'
  ) {
    throw new SyncDailyCliError(
      'FORBIDDEN_ENDPOINT',
      `허용되지 않은 API 경로입니다: ${pathWithQuery}`,
    );
  }
  if (pathWithQuery.includes('..') || pathWithQuery.includes('\\') || /[\0\r\n]/.test(pathWithQuery)) {
    throw new SyncDailyCliError(
      'FORBIDDEN_ENDPOINT',
      `경로 순회 또는 제어 문자가 감지되었습니다: ${pathWithQuery}`,
    );
  }

  const qIdx = pathWithQuery.indexOf('?');
  const pathname = qIdx === -1 ? pathWithQuery : pathWithQuery.slice(0, qIdx);
  const query = qIdx === -1 ? '' : pathWithQuery.slice(qIdx + 1);

  const matched = ALLOWED_DAILY_ENDPOINT_RULES.find(
    (rule) => rule.method === method && rule.pattern.test(pathname),
  );
  if (!matched) {
    throw new SyncDailyCliError(
      'FORBIDDEN_ENDPOINT',
      `허용 화이트리스트 외 요청입니다: ${method} ${pathname}`,
    );
  }

  if (query.length > 0) {
    if (!matched.allowLimitQuery || !/^limit=\d{1,3}$/.test(query)) {
      throw new SyncDailyCliError(
        'FORBIDDEN_QUERY',
        `허용되지 않은 쿼리 파라미터입니다: ${method} ${pathWithQuery}`,
      );
    }
  }

  return pathWithQuery;
}

function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 락 파일 경로(`.lock` 전용)의 격리 범위·SQLite/보호 파일 차단·심볼릭 링크·비정규 파일 차단을 검증한다.
 * - `allowTmpDir === true`(`--kis-lock-path`): `/tmp` 또는 `<cwd>/.local` 내부만 허용.
 * - `allowTmpDir === false`(`--autopilot-lock-path`): `<cwd>/.local` 내부만 허용.
 */
export function assertSafeLockPath(
  rawPath: string,
  cwd: string,
  label: string,
  allowTmpDir: boolean,
): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new SyncDailyCliError('FORBIDDEN_LOCK_PATH', `${label} 경로가 유효하지 않습니다.`);
  }

  const allowedLocalDir = path.resolve(cwd, '.local');
  const resolvedRealCwd = existsSync(cwd) ? realpathSync(cwd) : path.resolve(cwd);
  const allowedRealLocalDir = path.resolve(resolvedRealCwd, '.local');
  const allowedTmpDir = path.resolve('/tmp');
  const allowedRealTmpDir = existsSync(allowedTmpDir) ? realpathSync(allowedTmpDir) : allowedTmpDir;
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);

  const inLocalAlias = isPathInsideDir(resolved, allowedLocalDir);
  const inLocalReal = isPathInsideDir(resolved, allowedRealLocalDir);
  const inTmpAlias = allowTmpDir && isPathInsideDir(resolved, allowedTmpDir);
  const inTmpReal = allowTmpDir && isPathInsideDir(resolved, allowedRealTmpDir);
  const inLocal = inLocalAlias || inLocalReal;
  const inTmp = inTmpAlias || inTmpReal;
  if (!inLocal && !inTmp) {
    const allowedDesc = allowTmpDir
      ? `${allowedTmpDir} 또는 ${allowedLocalDir}`
      : allowedLocalDir;
    throw new SyncDailyCliError(
      'FORBIDDEN_LOCK_PATH',
      `${label} 경로는 반드시 ${allowedDesc} 내부여야 합니다(입력: ${rawPath}).`,
    );
  }

  const containmentBase = inLocalAlias
    ? allowedLocalDir
    : inLocalReal
      ? allowedRealLocalDir
      : inTmpAlias
        ? allowedTmpDir
        : allowedRealTmpDir;
  const relInsideBase = path.relative(containmentBase, resolved);
  for (const seg of relInsideBase.split(path.sep)) {
    const low = seg.toLowerCase();
    for (const forbidden of FORBIDDEN_PATH_TOKENS) {
      if (low === forbidden || low.includes(forbidden)) {
        throw new SyncDailyCliError(
          'FORBIDDEN_PROTECTED_PATH',
          `${label} 경로에 보호 대상 파일/확장자('${forbidden}')는 사용할 수 없습니다: ${rawPath}`,
        );
      }
    }
  }

  const baseName = path.basename(resolved);
  if (!SAFE_LOCK_BASENAME_RE.test(baseName)) {
    throw new SyncDailyCliError(
      'INVALID_LOCK_FILENAME',
      `${label} 파일명은 반드시 .lock 확장자의 안전한 파일명이어야 합니다(입력: ${baseName}).`,
    );
  }

  const expectedRealBase = inLocal
    ? existsSync(allowedRealLocalDir)
      ? realpathSync(allowedRealLocalDir)
      : allowedRealLocalDir
    : allowedRealTmpDir;

  let cur = path.dirname(resolved);
  const chain: string[] = [];
  while (true) {
    chain.push(cur);
    if (path.resolve(cur) === containmentBase || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }

  for (const dirCandidate of chain.reverse()) {
    if (existsSync(dirCandidate)) {
      const st = lstatSync(dirCandidate);
      const isAllowedTmpCandidate =
        path.resolve(dirCandidate) === allowedTmpDir ||
        path.resolve(dirCandidate) === allowedRealTmpDir;
      if (st.isSymbolicLink() && !isAllowedTmpCandidate) {
        throw new SyncDailyCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 상위 경로에 심볼릭 링크는 허용되지 않습니다: ${dirCandidate}`,
        );
      }
      if (!st.isDirectory() && !(st.isSymbolicLink() && isAllowedTmpCandidate)) {
        throw new SyncDailyCliError(
          'FORBIDDEN_FILE_TYPE',
          `${label} 상위 경로가 디렉터리가 아닙니다: ${dirCandidate}`,
        );
      }
      const realDir = realpathSync(dirCandidate);
      if (realDir !== expectedRealBase && !isPathInsideDir(realDir, expectedRealBase)) {
        throw new SyncDailyCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 실제 경로가 허용된 락 격리 디렉터리 외부를 가리킵니다: ${realDir}`,
        );
      }
    }
  }

  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new SyncDailyCliError(
        'FORBIDDEN_SYMLINK_PATH',
        `${label} 대상 파일은 심볼릭 링크일 수 없습니다: ${resolved}`,
      );
    }
    if (!st.isFile()) {
      throw new SyncDailyCliError(
        'FORBIDDEN_FILE_TYPE',
        `${label} 대상은 일반 파일이어야 합니다(디렉터리/FIFO/소켓 금지): ${resolved}`,
      );
    }
  } catch (err) {
    if (err instanceof SyncDailyCliError) throw err;
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code !== 'ENOENT') throw err;
  }

  // 부모 디렉터리를 realpathSync로 정규화해 심볼릭 링크 cwd/상위 경로에서도 동일한 커널 소켓 해시를 보장한다.
  const parentDir = path.dirname(resolved);
  let realParentDir: string;
  if (existsSync(parentDir)) {
    realParentDir = realpathSync(parentDir);
  } else {
    let existingAnc = parentDir;
    while (!existsSync(existingAnc) && path.dirname(existingAnc) !== existingAnc) {
      existingAnc = path.dirname(existingAnc);
    }
    const realAnc = existsSync(existingAnc) ? realpathSync(existingAnc) : existingAnc;
    realParentDir = path.resolve(realAnc, path.relative(existingAnc, parentDir));
  }
  if (realParentDir !== expectedRealBase && !isPathInsideDir(realParentDir, expectedRealBase)) {
    throw new SyncDailyCliError(
      'FORBIDDEN_SYMLINK_PATH',
      `${label} 실제 상위 경로가 허용된 락 격리 디렉터리 외부를 가리킵니다: ${realParentDir}`,
    );
  }

  return path.join(realParentDir, baseName);
}

/** 종목 CSV를 검증·정규화하고 기준 종목 `069500`을 항상 맨 앞에 배치한다. */
export function parseAndNormalizeCodes(rawCsv: string): string[] {
  const rawTokens = rawCsv.split(',');
  if (rawTokens.length === 0) {
    throw new SyncDailyCliError('INVALID_CODES', '--codes에 최소 1개 이상의 종목코드가 필요합니다.');
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const token of rawTokens) {
    const code = token.trim().toUpperCase();
    if (!SYMBOL_CODE_RE.test(code)) {
      throw new SyncDailyCliError(
        'INVALID_SYMBOL_CODE',
        `종목코드는 6자리 영숫자여야 합니다(입력: '${token}').`,
      );
    }
    if (!seen.has(code)) {
      seen.add(code);
      normalized.push(code);
    }
  }
  const withoutRef = normalized.filter((c) => c !== DEFAULT_REFERENCE_CODE);
  return [DEFAULT_REFERENCE_CODE, ...withoutRef];
}

/** CLI 인자를 엄격 파싱하고 보안·기간·캘린더 제약을 사전 검증한다. */
export function parseSyncDailyArgs(
  argv: readonly string[],
  options: { cwd?: string; now?: Date } = {},
): SyncDailyCliOptions {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const defaultAutopilotLockPath = path.join(cwd, '.local', 'research-autopilot.lock');
  const nowDate = options.now ?? new Date();

  if (argv.includes('--help') || argv.includes('-h')) {
    return {
      help: true,
      baseUrl: DEFAULT_BASE_URL,
      codes: [...DEFAULT_SYNC_CODES],
      years: DEFAULT_YEARS,
      from: '',
      to: '',
      captureDate: getKstClockParts(nowDate).ymd,
      expectedDates: [],
      kisLockPath: DEFAULT_KIS_LOCK_PATH,
      autopilotLockPath: defaultAutopilotLockPath,
      stepDelayMs: DEFAULT_STEP_DELAY_MS,
      maxStepsPerSymbol: DEFAULT_MAX_STEPS_PER_SYMBOL,
      allowShort: false,
      dryRun: false,
      json: argv.includes('--json'),
      cwd,
    };
  }

  let baseUrlRaw = DEFAULT_BASE_URL;
  let codesRaw = DEFAULT_SYNC_CODES.join(',');
  let years = DEFAULT_YEARS;
  let fromExplicit: string | null = null;
  let toExplicit: string | null = null;
  let kisLockPathRaw = DEFAULT_KIS_LOCK_PATH;
  let autopilotLockPathRaw = defaultAutopilotLockPath;
  let stepDelayMs = DEFAULT_STEP_DELAY_MS;
  let maxStepsPerSymbol = DEFAULT_MAX_STEPS_PER_SYMBOL;
  let allowShort = false;
  let dryRun = false;
  let json = false;

  const takeValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new SyncDailyCliError('MISSING_ARG_VALUE', `${flag} 옵션의 값이 필요합니다.`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--allow-short') {
      allowShort = true;
      continue;
    }
    if (arg === '--base-url') {
      baseUrlRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--codes') {
      codesRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--years') {
      const val = takeValue(arg, i);
      i += 1;
      if (!/^\d+$/.test(val)) {
        throw new SyncDailyCliError(
          'INVALID_YEARS',
          `--years는 정수여야 합니다(표준 ${MIN_STANDARD_YEARS}~${MAX_YEARS}, --allow-short 시 ${MIN_SHORT_YEARS}~${MAX_YEARS}): ${val}`,
        );
      }
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed < MIN_SHORT_YEARS || parsed > MAX_YEARS) {
        throw new SyncDailyCliError(
          'INVALID_YEARS',
          `--years는 ${MIN_SHORT_YEARS}~${MAX_YEARS} 사이의 정수여야 합니다: ${val}`,
        );
      }
      years = parsed;
      continue;
    }
    if (arg === '--from') {
      const val = takeValue(arg, i);
      i += 1;
      if (!isValidYmd(val)) {
        throw new SyncDailyCliError('INVALID_FROM_DATE', `--from은 유효한 YYYYMMDD 날짜여야 합니다: ${val}`);
      }
      fromExplicit = val;
      continue;
    }
    if (arg === '--to') {
      const val = takeValue(arg, i);
      i += 1;
      if (!isValidYmd(val)) {
        throw new SyncDailyCliError('INVALID_TO_DATE', `--to는 유효한 YYYYMMDD 날짜여야 합니다: ${val}`);
      }
      toExplicit = val;
      continue;
    }
    if (arg === '--kis-lock-path' || arg === '--kis-lock') {
      kisLockPathRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--autopilot-lock-path') {
      autopilotLockPathRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--step-delay-ms') {
      const val = takeValue(arg, i);
      i += 1;
      if (!/^\d+$/.test(val)) {
        throw new SyncDailyCliError('INVALID_STEP_DELAY', `--step-delay-ms는 0~${MAX_STEP_DELAY_MS} 정수여야 합니다: ${val}`);
      }
      const parsed = Number(val);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_STEP_DELAY_MS) {
        throw new SyncDailyCliError('INVALID_STEP_DELAY', `--step-delay-ms는 0~${MAX_STEP_DELAY_MS} 정수여야 합니다: ${val}`);
      }
      stepDelayMs = parsed;
      continue;
    }
    if (arg === '--max-steps-per-symbol') {
      const val = takeValue(arg, i);
      i += 1;
      if (!/^\d+$/.test(val)) {
        throw new SyncDailyCliError('INVALID_MAX_STEPS', `--max-steps-per-symbol은 1~${MAX_STEPS_UPPER_BOUND} 정수여야 합니다: ${val}`);
      }
      const parsed = Number(val);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_STEPS_UPPER_BOUND) {
        throw new SyncDailyCliError('INVALID_MAX_STEPS', `--max-steps-per-symbol은 1~${MAX_STEPS_UPPER_BOUND} 정수여야 합니다: ${val}`);
      }
      maxStepsPerSymbol = parsed;
      continue;
    }
    throw new SyncDailyCliError('UNKNOWN_ARG', `지원하지 않는 CLI 옵션입니다: ${arg}`);
  }

  if (!allowShort && years < MIN_STANDARD_YEARS) {
    throw new SyncDailyCliError(
      'INVALID_YEARS',
      `표준 모드에서 --years는 ${MIN_STANDARD_YEARS}~${MAX_YEARS}만 허용됩니다(입력: ${years}; 3년 이하는 756거래일 미만이므로 --allow-short가 필요합니다).`,
    );
  }

  const baseUrl = validateLoopbackDailyBaseUrl(baseUrlRaw);
  const codes = parseAndNormalizeCodes(codesRaw);
  const kisLockPath = assertSafeLockPath(kisLockPathRaw, cwd, '--kis-lock-path', true);
  const autopilotLockPath = assertSafeLockPath(
    autopilotLockPathRaw,
    cwd,
    '--autopilot-lock-path',
    false,
  );
  if (kisLockPath === autopilotLockPath) {
    throw new SyncDailyCliError(
      'SAME_LOCK_PATHS',
      '--kis-lock-path와 --autopilot-lock-path는 서로 다른 파일 경로여야 합니다.',
    );
  }

  const to = toExplicit ?? resolveDefaultTargetToDate(nowDate);
  const from = fromExplicit ?? resolveDefaultFromDate(to, years);

  if (from > to) {
    throw new SyncDailyCliError(
      'INVALID_DATE_RANGE',
      `--from(${from})은 --to(${to})보다 늦을 수 없습니다.`,
    );
  }
  const spanDays = diffDaysInclusive(from, to);
  if (spanDays > MAX_DAILY_RANGE_DAYS) {
    throw new SyncDailyCliError(
      'DATE_RANGE_TOO_LONG',
      `수집 기간은 최대 ${MAX_DAILY_RANGE_DAYS}일입니다(입력: ${spanDays}일).`,
    );
  }
  const fromYear = Number(from.slice(0, 4));
  const toYear = Number(to.slice(0, 4));
  if (!isHistoricalCalendarYearCovered(fromYear) || !isHistoricalCalendarYearCovered(toYear)) {
    throw new SyncDailyCliError(
      'UNCOVERED_CALENDAR_YEAR',
      `수집 연도(${fromYear}~${toYear})가 KRX 과거 캘린더 커버 범위(${KRX_HISTORICAL_MIN_YEAR}~${KRX_HISTORICAL_MAX_YEAR})를 벗어났습니다.`,
    );
  }

  const expectedDates = krxHistoricalTradingDates(from, to);
  if (expectedDates.length === 0) {
    throw new SyncDailyCliError(
      'EMPTY_CALENDAR_RANGE',
      `지정 기간(${from}~${to})에 유효한 KRX 거래일이 없습니다.`,
    );
  }
  if (!allowShort && expectedDates.length < MIN_PROMOTION_TRADING_DAYS) {
    throw new SyncDailyCliError(
      'SHORT_CALENDAR_RANGE',
      `기대 KRX 거래일(${expectedDates.length}일)이 최소 장기 기준(${MIN_PROMOTION_TRADING_DAYS}거래일) 미만입니다. 짧은 구간 테스트가 목적이면 --allow-short를 명시하세요.`,
    );
  }

  return {
    help: false,
    baseUrl,
    codes,
    years,
    from,
    to,
    captureDate: getKstClockParts(nowDate).ymd,
    expectedDates,
    kisLockPath,
    autopilotLockPath,
    stepDelayMs,
    maxStepsPerSymbol,
    allowShort,
    dryRun,
    json,
    cwd,
    ...(options.now ? { now: () => options.now! } : {}),
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    return code === 'EPERM';
  }
}

interface LockFilePayload {
  pid: number;
  token: string;
  owner: string;
  startedAt: string;
  expiresAt: string;
}

interface ParsedOwnedLockPayload {
  pid: number;
  token: string;
  startedAt: string;
  expiresAt: string;
}

/**
 * 본 스크립트(`sync-adjusted-daily`) 또는 상호 배제 대상(`research-autopilot`)이 작성한
 * 유효 JSON 락 스키마인지 엄격 검증한다.
 * - 0바이트 OS `flock(2)` 파일, 비-JSON 텍스트, 타 프로세스 JSON 파일은 절대 소유 락으로 간주하지 않는다.
 */
function parseOwnedLockFilePayload(raw: string): ParsedOwnedLockPayload | null {
  if (raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.pid !== 'number' || !Number.isInteger(obj.pid) || obj.pid <= 0) {
    return null;
  }
  if (typeof obj.token !== 'string' || obj.token.trim().length === 0) {
    return null;
  }
  if (typeof obj.startedAt !== 'string' || !Number.isFinite(Date.parse(obj.startedAt))) {
    return null;
  }
  if (typeof obj.expiresAt !== 'string' || !Number.isFinite(Date.parse(obj.expiresAt))) {
    return null;
  }
  const isSyncOwned = obj.owner === 'sync-adjusted-daily';
  const isAutopilotOwned =
    typeof obj.weekKey === 'string' &&
    obj.weekKey.length > 0 &&
    typeof obj.timeoutMs === 'number' &&
    Number.isFinite(obj.timeoutMs);
  if (!isSyncOwned && !isAutopilotOwned) {
    return null;
  }
  return {
    pid: obj.pid,
    token: obj.token,
    startedAt: obj.startedAt,
    expiresAt: obj.expiresAt,
  };
}

interface AcquiredLockHandle {
  lockPath: string;
  token: string;
  release: () => Promise<void>;
}

type LockAcquireResult =
  | { acquired: true; handle: AcquiredLockHandle }
  | { acquired: false; reason: string; code?: 'FOREIGN_LOCK_FILE' | 'LOCK_HELD' };

/** 정규화된 락 경로로부터 커널 추상 소켓 식별 해시(32자리 SHA-256 hex)를 계산한다. */
export function computeKernelSocketHash(normalizedLockPath: string): string {
  return createHash('sha256').update(normalizedLockPath).digest('hex').slice(0, 32);
}

/**
 * Linux 추상 Unix 도메인 소켓(비-Linux는 `.sock` 로컬 소켓) 커널 뮤텍스를 획득한다.
 * - 숫자 TCP 포트를 일절 사용하지 않으며 문자열 소켓 경로에만 `listen(UNIX_SOCKET_PATH)`한다.
 * - `socketPrefix`를 `gon-stock03-research-autopilot`으로 맞추어 `scripts/research-autopilot.ts`와 OS 커널 수준 상호 배제를 공유한다.
 */
async function acquireKernelSocketMutex(
  resolvedLockPath: string,
  socketPrefix: string,
): Promise<{ close: () => Promise<void> } | null> {
  const hash = computeKernelSocketHash(resolvedLockPath);
  const isLinux = process.platform === 'linux';
  const UNIX_SOCKET_PATH = isLinux ? `\0${socketPrefix}-${hash}` : `${resolvedLockPath}.sock`;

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
    srv.listen(UNIX_SOCKET_PATH, () => {
      srv.removeListener('error', onError);
      resolvePromise({
        async close() {
          await new Promise<void>((done) => {
            srv.close(() => done());
          });
          if (!isLinux) {
            await unlink(UNIX_SOCKET_PATH).catch(() => {});
          }
        },
      });
    });
  });
}

/**
 * 커널 소켓 뮤텍스로 직렬화된 로컬 `.lock` 파일 획득·stale 회수를 수행한다.
 * - 외부 0바이트 `flock(2)` 파일 또는 비-JSON/타 스키마 락 파일은 절대 `rename`·`unlink`하지 않고 즉시 보존 후 스킵한다(`FOREIGN_LOCK_FILE`).
 * - 유효한 소유 JSON 락 파일은 커널 소켓이 비어 있고 (`!isPidAlive(pid)` 또는 `expiresAt <= nowMs`)일 때만 스테일 회수한다.
 */
async function acquireKernelFileLock(
  lockPath: string,
  socketPrefix: string,
  nowMs = Date.now(),
): Promise<LockAcquireResult> {
  const lockDir = path.dirname(lockPath);
  await mkdir(lockDir, { recursive: true });

  const kernelMutex = await acquireKernelSocketMutex(lockPath, socketPrefix);
  if (!kernelMutex) {
    return {
      acquired: false,
      code: 'LOCK_HELD',
      reason: `커널 락(${lockPath})을 다른 활성 실행 인스턴스가 점유 중이므로 즉시 스킵합니다.`,
    };
  }

  let acquiredIno = 0;
  const token = randomUUID();
  const tmpPath = path.join(lockDir, `.sync-adjusted-daily-lock-${process.pid}-${token}.tmp`);

  try {
    try {
      const existingStat = await lstat(lockPath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new SyncDailyCliError(
          'FORBIDDEN_LOCK_TARGET',
          `락 경로가 일반 파일이 아니거나 심볼릭 링크입니다: ${lockPath}`,
        );
      }

      const raw = await readFile(lockPath, 'utf8');
      const owned = parseOwnedLockFilePayload(raw);
      if (owned === null) {
        await kernelMutex.close();
        return {
          acquired: false,
          code: 'FOREIGN_LOCK_FILE',
          reason: `외부 또는 비-JSON 락 파일(${lockPath})이 존재하므로 원본 inode·내용을 보존하고 덮어쓰기 없이 즉시 중단합니다(OS flock 파일은 전용 내부 락 경로와 분리하세요).`,
        };
      }

      const expiresMs = Date.parse(owned.expiresAt);
      const isExpired = Number.isFinite(expiresMs) && expiresMs <= nowMs;
      if (!isExpired && isPidAlive(owned.pid)) {
        await kernelMutex.close();
        return {
          acquired: false,
          code: 'LOCK_HELD',
          reason: `로컬 락(${lockPath})이 생존 PID ${owned.pid}(만료: ${owned.expiresAt})에 의해 점유 중이므로 스킵합니다.`,
        };
      }
    } catch (err) {
      if (err instanceof SyncDailyCliError) throw err;
      const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
      if (code !== 'ENOENT') throw err;
    }

    const payload: LockFilePayload = {
      pid: process.pid,
      token,
      owner: 'sync-adjusted-daily',
      startedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + LOCK_TTL_MS).toISOString(),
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
            // 이미 정리된 경우 무시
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

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CLOSED',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

function isConnectionFailure(err: unknown): boolean {
  let cursor: unknown = err;
  for (let depth = 0; depth < 4 && cursor && typeof cursor === 'object'; depth += 1) {
    const e = cursor as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (typeof e.code === 'string' && CONNECTION_ERROR_CODES.has(e.code)) {
      return true;
    }
    if (e.name === 'AbortError' || e.name === 'TimeoutError') {
      return true;
    }
    const msg = typeof e.message === 'string' ? e.message : '';
    if (
      /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|fetch failed|connect ECONN|terminated|premature close|socket hang up|other side closed/i.test(
        msg,
      )
    ) {
      return true;
    }
    cursor = e.cause;
  }
  return false;
}

/**
 * `Content-Type` 헤더의 첫 세미콜론(`;`) 앞 MIME essence만 추출해 JSON MIME 여부를 엄격 검사한다.
 * - `application/json` 또는 `*+json` 구조화 접미사만 허용하며 `text/plain; profile=application/json` 등을 거부한다.
 */
export function isJsonMimeContentType(headerValue: string | null | undefined): boolean {
  if (typeof headerValue !== 'string') return false;
  const semiIdx = headerValue.indexOf(';');
  const essence = (semiIdx === -1 ? headerValue : headerValue.slice(0, semiIdx))
    .trim()
    .toLowerCase();
  if (essence === 'application/json') return true;
  return /^[a-z0-9!#$&^_.-]+\/[a-z0-9!#$&^_.-]+\+json$/.test(essence);
}

/**
 * 장기 수정주가 수집 전용 단일 검증 HTTP 클라이언트 함수(파일 전체에서 유일한 `fetch` 호출 지점).
 * - 루프백 `baseUrl`, 허용 화이트리스트 경로, `redirect: 'error'`, 타임아웃, POST CSRF 헤더를 강제한다.
 * - 응답 본문 수신(`response.text()`)과 `JSON.parse()`를 엄격 분리해 본문 스트림 단절(`ECONNRESET` 등)을 연결 오류로 분류한다.
 */
async function dailyApiRequest<T>(
  baseUrl: string,
  method: 'GET' | 'POST',
  pathWithQuery: string,
  options: { body?: Record<string, unknown>; requestTimeoutMs?: number } = {},
): Promise<{ status: number; data: T }> {
  const safeBaseUrl = validateLoopbackDailyBaseUrl(baseUrl);
  const safePath = assertAllowedDailyEndpoint(method, pathWithQuery);
  const fullUrl = `${safeBaseUrl}${safePath}`;
  const requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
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
      throw new DailyApiClientError(
        0,
        'SERVER_UNAVAILABLE',
        `로컬 백엔드(${safeBaseUrl})에 연결할 수 없습니다.`,
        true,
      );
    }
    throw new DailyApiClientError(
      0,
      'REQUEST_FAILED',
      err instanceof Error ? err.message : '로컬 백엔드 요청 실행 중 오류가 발생했습니다.',
      false,
    );
  }

  const rawContentType = response.headers.get('content-type') ?? '';
  const isJsonContentType = isJsonMimeContentType(rawContentType);

  let rawBodyText: string;
  try {
    rawBodyText = await response.text();
  } catch (err) {
    if (isConnectionFailure(err) || err instanceof TypeError) {
      throw new DailyApiClientError(
        0,
        'SERVER_UNAVAILABLE',
        `로컬 백엔드(${safeBaseUrl}) 응답 본문 수신 중 연결이 단절되었습니다.`,
        true,
      );
    }
    throw new DailyApiClientError(
      0,
      'BODY_READ_FAILED',
      err instanceof Error ? err.message : '로컬 백엔드 응답 본문을 읽지 못했습니다.',
      true,
    );
  }

  let parsedRaw: unknown = null;
  let jsonParseOk = false;
  if (isJsonContentType) {
    try {
      parsedRaw = JSON.parse(rawBodyText);
      jsonParseOk = true;
    } catch {
      parsedRaw = null;
      jsonParseOk = false;
    }
  }

  const parsedObject =
    jsonParseOk && parsedRaw !== null && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)
      ? (parsedRaw as Record<string, unknown>)
      : null;

  if (!response.ok) {
    const code =
      parsedObject && typeof parsedObject.reasonCode === 'string'
        ? parsedObject.reasonCode
        : parsedObject && typeof parsedObject.code === 'string'
          ? parsedObject.code
          : `HTTP_${response.status}`;
    const message =
      parsedObject && typeof parsedObject.error === 'string'
        ? parsedObject.error
        : `로컬 API 오류 (HTTP ${response.status})`;
    throw new DailyApiClientError(response.status, code, message, false);
  }

  if (!isJsonContentType) {
    throw new DailyApiClientError(
      response.status,
      'INVALID_CONTENT_TYPE',
      `로컬 API가 JSON이 아닌 응답을 반환했습니다(content-type: ${rawContentType || '없음'}).`,
      false,
    );
  }

  if (!parsedObject) {
    throw new DailyApiClientError(
      response.status,
      'INVALID_JSON_RESPONSE',
      '로컬 API가 유효한 JSON 객체를 반환하지 않았습니다.',
      false,
    );
  }

  return { status: response.status, data: parsedObject as T };
}

function isSyncConflictApiError(err: unknown): err is DailyApiClientError {
  if (!(err instanceof DailyApiClientError)) return false;
  if (err.status !== 409) return false;
  return err.code === 'COLLECTION_ACTIVE' || /장후\s*시세|동기화/.test(err.message);
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface SyncInventoryResponse {
  running?: boolean;
  active?: Record<string, unknown> | null;
}

interface DatasetsResponse {
  datasets?: ObservedDatasetSnapshot[];
}

interface DailyRunResponse {
  run: DailyRun;
}

interface DailyDetailResponse {
  run: DailyRun;
  bars: DailyPrice[];
}

/**
 * `GET /api/research/datasets` 응답 스키마를 엄격 검증하고 `observed-daily-local` 항목을 추출한다.
 * - `datasets` 배열 부재(예: `{}`) 또는 배열 항목의 `id` 문자열 누락 시 즉시 `INVALID_DATASETS_SCHEMA` 오류를 발생시킨다.
 * - `promotable` 및 `available`은 반드시 엄격 불리언(`=== true`)으로만 판정한다(`"false"` 문자열 진리값 오판 차단).
 */
function parseAndExtractObservedDataset(payload: unknown): ObservedDatasetSnapshot | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new DailyApiClientError(
      200,
      'INVALID_DATASETS_SCHEMA',
      'GET /api/research/datasets 응답이 유효한 JSON 객체가 아닙니다.',
      false,
    );
  }
  const datasets = (payload as { datasets?: unknown }).datasets;
  if (!Array.isArray(datasets)) {
    throw new DailyApiClientError(
      200,
      'INVALID_DATASETS_SCHEMA',
      'GET /api/research/datasets 응답에 datasets 배열이 누락되었습니다.',
      false,
    );
  }
  for (const item of datasets) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      typeof (item as { id?: unknown }).id !== 'string' ||
      (item as { id: string }).id.trim().length === 0
    ) {
      throw new DailyApiClientError(
        200,
        'INVALID_DATASETS_SCHEMA',
        'GET /api/research/datasets 배열 항목에 유효한 문자열 id가 누락되었습니다.',
        false,
      );
    }
  }
  const found = (datasets as Array<Record<string, unknown>>).find(
    (d) => d.id === 'observed-daily-local',
  );
  if (!found) return null;
  const tradingDays =
    typeof found.tradingDays === 'number' && Number.isFinite(found.tradingDays)
      ? found.tradingDays
      : 0;
  const assetCount =
    typeof found.assetCount === 'number' && Number.isFinite(found.assetCount)
      ? found.assetCount
      : 0;
  return {
    id: String(found.id),
    datasetKind: typeof found.datasetKind === 'string' ? found.datasetKind : '',
    available: found.available === true,
    promotable: found.promotable === true,
    tradingDays,
    assetCount,
    datasetSha: typeof found.datasetSha === 'string' ? found.datasetSha : null,
    sufficiencyStatus: typeof found.sufficiencyStatus === 'string' ? found.sufficiencyStatus : '',
  };
}

function isSyncInventoryRunning(syncData: SyncInventoryResponse | null | undefined): boolean {
  if (!syncData || typeof syncData !== 'object') return false;
  if (syncData.running === true) return true;
  if (syncData.active !== null && syncData.active !== undefined) return true;
  return false;
}

interface CollectSingleSymbolOutcome {
  run: DailyRun | null;
  bars: DailyPrice[];
  error: string | null;
  pages: number;
}

async function collectSingleSymbol(
  callApi: <T>(
    method: 'GET' | 'POST',
    apiPath: string,
    body?: Record<string, unknown>,
  ) => Promise<{ status: number; data: T }>,
  params: {
    code: string;
    runId: string;
    from: string;
    to: string;
    expectedDates: string[];
    stepDelayMs: number;
    maxStepsPerSymbol: number;
    nowFn: () => Date;
    runCaptureDate: string;
  },
): Promise<CollectSingleSymbolOutcome> {
  const assertMidnightSafe = () => {
    const check = checkMidnightSafety(params.nowFn, params.runCaptureDate);
    if (!check.ok) {
      throw new AbortSyncLoopError(check.status, check.reason, check.exitCode);
    }
  };

  assertMidnightSafe();
  const startRes = await callApi<DailyRunResponse>('POST', '/api/data/daily', {
    id: params.runId,
    code: params.code,
    from: params.from,
    to: params.to,
    adjustment: 'adjusted',
    calendar: {
      source: calendarSource,
      dates: params.expectedDates,
    },
  });

  let run = startRes.data.run;
  let stepCount = 0;

  while (!run.coverageComplete && run.nextDate !== null) {
    if (stepCount >= params.maxStepsPerSymbol) {
      return {
        run,
        bars: [],
        pages: run.status?.pages ?? stepCount,
        error: `최대 스텝 상한(${params.maxStepsPerSymbol})을 초과했습니다.`,
      };
    }
    if (stepCount > 0 && params.stepDelayMs > 0) {
      await sleepMs(params.stepDelayMs);
    }
    assertMidnightSafe();
    stepCount += 1;
    const stepRes = await callApi<DailyRunResponse>('POST', '/api/data/daily/step', {
      id: params.runId,
    });
    run = stepRes.data.run;
    if (typeof run.status?.error === 'string' && run.status.error.trim().length > 0) {
      return {
        run,
        bars: [],
        pages: run.status?.pages ?? stepCount,
        error: run.status.error,
      };
    }
  }

  if (!UUID_RE.test(params.runId)) {
    throw new SyncDailyCliError('INVALID_RUN_ID', `유효하지 않은 수집 ID입니다: ${params.runId}`);
  }
  const detailRes = await callApi<DailyDetailResponse>('GET', `/api/data/daily/${params.runId}`);
  const finalRun = detailRes.data.run ?? run;
  const bars = Array.isArray(detailRes.data.bars) ? detailRes.data.bars : [];
  return {
    run: finalRun,
    bars,
    pages: finalRun.status?.pages ?? stepCount,
    error:
      typeof finalRun.status?.error === 'string' && finalRun.status.error.trim().length > 0
        ? finalRun.status.error
        : null,
  };
}

/**
 * 장기 수정주가 일봉 수집 오케스트레이터 핵심 실행 함수(CLI 및 통합 테스트 공용).
 */
export async function runSyncAdjustedDaily(opts: SyncDailyCliOptions): Promise<SyncDailyReport> {
  const baseUrl = validateLoopbackDailyBaseUrl(opts.baseUrl);
  const codes = parseAndNormalizeCodes(opts.codes.join(','));
  const kisLockPath = assertSafeLockPath(opts.kisLockPath, opts.cwd, '--kis-lock-path', true);
  const autopilotLockPath = assertSafeLockPath(
    opts.autopilotLockPath,
    opts.cwd,
    '--autopilot-lock-path',
    false,
  );
  if (kisLockPath === autopilotLockPath) {
    throw new SyncDailyCliError(
      'SAME_LOCK_PATHS',
      '--kis-lock-path와 --autopilot-lock-path는 서로 다른 파일 경로여야 합니다.',
    );
  }

  const nowFn = opts.now ?? (() => new Date());
  const runCaptureDate = getKstClockParts(nowFn()).ymd;
  const reqTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const notes: string[] = [];
  if (opts.allowShort && opts.expectedDates.length < MIN_PROMOTION_TRADING_DAYS) {
    notes.push(
      `--allow-short 활성화: 기대 거래일(${opts.expectedDates.length}일)이 승격 최소 기준(${MIN_PROMOTION_TRADING_DAYS}일) 미만입니다.`,
    );
  }

  let syncRunning: boolean | null = null;
  let observedBefore: ObservedDatasetSnapshot | null = null;
  let observedAfter: ObservedDatasetSnapshot | null = null;
  let referenceCalendarCheck: ReferenceCalendarCheckResult | null = null;
  const symbols: SymbolSyncResult[] = [];

  const buildReport = (patch: {
    status: SyncDailyStatus;
    detail: string;
    exitCode: number;
    promotionReady?: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
  }): SyncDailyReport => ({
    schemaVersion: 'sync-adjusted-daily-report/1',
    generatedAt: nowFn().toISOString(),
    baseUrl,
    status: patch.status,
    promotionReady: patch.promotionReady ?? false,
    detail: patch.detail,
    promotionNotice: ADJUSTED_SYNC_PROMOTION_NOTICE,
    dryRun: opts.dryRun,
    from: opts.from,
    to: opts.to,
    captureDate: runCaptureDate,
    years: opts.years,
    calendarSource,
    calendarVersion: KRX_HISTORICAL_CALENDAR_VERSION,
    calendarSha256: KRX_HISTORICAL_CALENDAR_SHA256,
    expectedTradingDays: opts.expectedDates.length,
    referenceCode: DEFAULT_REFERENCE_CODE,
    codes: [...codes],
    syncRunning,
    referenceCalendarCheck,
    symbols,
    observedBefore,
    observedAfter,
    notes,
    errorCode: patch.errorCode ?? null,
    errorMessage: patch.errorMessage ?? null,
    exitCode: patch.exitCode,
  });

  const callApi = <T>(method: 'GET' | 'POST', apiPath: string, body?: Record<string, unknown>) =>
    dailyApiRequest<T>(baseUrl, method, apiPath, { body, requestTimeoutMs: reqTimeoutMs });

  // 1) KST 자정 경계 가드(23:55 KST 이상이면 쓰기 없이 즉시 종료, --dry-run 제외)
  if (!opts.dryRun) {
    const initialMidnight = checkMidnightSafety(nowFn, runCaptureDate);
    if (!initialMidnight.ok) {
      return buildReport({
        status: initialMidnight.status,
        detail: initialMidnight.reason,
        exitCode: initialMidnight.exitCode,
      });
    }
  }

  // 2) --dry-run 경로: 순수 readOnly GET /api/research/datasets만 조회 (서버·클라이언트 쓰기 0건)
  if (opts.dryRun) {
    notes.push(ADJUSTED_SYNC_DRY_RUN_NOTE);
    try {
      const dsRes = await callApi<DatasetsResponse>('GET', '/api/research/datasets');
      observedBefore = parseAndExtractObservedDataset(dsRes.data);
      return buildReport({
        status: 'DRY_RUN_OK',
        detail: `드라이런 확인 완료: 대상 ${codes.length}종목 (${opts.from}~${opts.to}, 기대 ${opts.expectedDates.length}거래일). ${ADJUSTED_SYNC_DRY_RUN_NOTE}`,
        exitCode: EX_OK,
      });
    } catch (err) {
      if (err instanceof DailyApiClientError && err.isConnectionError) {
        return buildReport({
          status: 'SKIPPED_SERVER_UNAVAILABLE',
          detail: `${err.message} (자동 기동 금지, 종료 코드 ${EX_TEMPFAIL})`,
          errorCode: err.code,
          errorMessage: err.message,
          exitCode: EX_TEMPFAIL,
        });
      }
      const errCode = err instanceof DailyApiClientError ? err.code : 'DRY_RUN_ERROR';
      const errMsg = err instanceof Error ? err.message : String(err);
      return buildReport({
        status: 'FAILED',
        detail: `드라이런 조회 실패(${errCode}): ${errMsg}`,
        errorCode: errCode,
        errorMessage: errMsg,
        exitCode: EX_FAIL,
      });
    }
  }

  // 3) 2중 커널 소켓 뮤텍스 락 고정 순서 획득 (kisLockPath -> autopilotLockPath)
  const lockNowMs = nowFn().getTime();
  const kisLockRes = await acquireKernelFileLock(kisLockPath, 'gon-stock03-kis-lock', lockNowMs);
  if (!kisLockRes.acquired) {
    return buildReport({
      status: 'SKIPPED_LOCK_HELD',
      detail: `KIS 직렬화 락 점유/외부 락 감지로 수집을 스킵합니다: ${kisLockRes.reason}`,
      errorCode: kisLockRes.code === 'FOREIGN_LOCK_FILE' ? 'FOREIGN_LOCK_FILE' : null,
      errorMessage: kisLockRes.code === 'FOREIGN_LOCK_FILE' ? kisLockRes.reason : null,
      exitCode: EX_OK,
    });
  }
  const kisLock = kisLockRes.handle;

  let autopilotLock: AcquiredLockHandle | null = null;
  try {
    const autopilotLockRes = await acquireKernelFileLock(
      autopilotLockPath,
      'gon-stock03-research-autopilot',
      lockNowMs,
    );
    if (!autopilotLockRes.acquired) {
      return buildReport({
        status: 'SKIPPED_LOCK_HELD',
        detail: `연구 자동화 상호 배제 락 점유/외부 락 감지로 수집을 스킵합니다: ${autopilotLockRes.reason}`,
        errorCode: autopilotLockRes.code === 'FOREIGN_LOCK_FILE' ? 'FOREIGN_LOCK_FILE' : null,
        errorMessage: autopilotLockRes.code === 'FOREIGN_LOCK_FILE' ? autopilotLockRes.reason : null,
        exitCode: EX_OK,
      });
    }
    autopilotLock = autopilotLockRes.handle;

    // 4) 장후 동기화 충돌 확인 및 수집 전 데이터셋 요약 조회
    const syncRes = await callApi<SyncInventoryResponse>('GET', '/api/data/sync');
    syncRunning = isSyncInventoryRunning(syncRes.data);
    if (syncRunning) {
      return buildReport({
        status: 'SKIPPED_SYNC_RUNNING',
        detail: `장후 시세 동기화가 실행 중이므로 충돌 방지를 위해 쓰기 없이 종료합니다(종료 코드 ${EX_TEMPFAIL}).`,
        exitCode: EX_TEMPFAIL,
      });
    }

    const dsBeforeRes = await callApi<DatasetsResponse>('GET', '/api/research/datasets');
    observedBefore = parseAndExtractObservedDataset(dsBeforeRes.data);

    // 5) 1단계: 기준 종목(069500) 수집 및 양방향 과거 캘린더 선검증 (Fail-Closed)
    const refCode = codes[0]!;
    const refRunId = buildDeterministicUuid(
      'sync-adjusted-daily',
      refCode,
      opts.from,
      opts.to,
      'adjusted',
      runCaptureDate,
    );
    const refOutcome = await collectSingleSymbol(callApi, {
      code: refCode,
      runId: refRunId,
      from: opts.from,
      to: opts.to,
      expectedDates: opts.expectedDates,
      stepDelayMs: opts.stepDelayMs,
      maxStepsPerSymbol: opts.maxStepsPerSymbol,
      nowFn,
      runCaptureDate,
    });

    if (refOutcome.error || !refOutcome.run || !refOutcome.run.coverageComplete) {
      const refQuality = refOutcome.run?.quality?.state ?? 'failed';
      symbols.push({
        code: refCode,
        runId: refRunId,
        isReference: true,
        status: 'failed',
        qualityState: refQuality,
        coverageComplete: Boolean(refOutcome.run?.coverageComplete),
        barsCount: refOutcome.bars.length,
        pages: refOutcome.pages,
        error: refOutcome.error ?? '기준 종목 수집이 완료되지 않았습니다.',
      });
      return buildReport({
        status: 'FAILED_REFERENCE_COLLECTION',
        detail: `기준 종목(${refCode}) 수집 실패로 나머지 종목을 호출하지 않고 중단합니다: ${refOutcome.error ?? '미완료'}`,
        errorCode: 'REFERENCE_COLLECTION_FAILED',
        errorMessage: refOutcome.error ?? '기준 종목 수집이 완료되지 않았습니다.',
        exitCode: EX_FAIL,
      });
    }

    const verification = verifyHistoricalCalendar(opts.from, opts.to, refOutcome.bars);
    const refQualityState = refOutcome.run.quality?.state ?? 'unverified';
    referenceCalendarCheck = {
      code: refCode,
      runId: refRunId,
      verified: verification.verified,
      qualityState: refQualityState,
      expectedCount: verification.dates.length,
      barsCount: refOutcome.bars.length,
      mismatch: verification.mismatch,
      source: verification.source,
    };

    const refCalendarOk =
      verification.verified && verification.mismatch.length === 0 && refQualityState === 'passed';
    if (!refCalendarOk) {
      const mismatchPreview = verification.mismatch.slice(0, 10).join(', ');
      const reason =
        `기준 종목(${refCode}) 캘린더 양방향 검증 실패 ` +
        `(quality=${refQualityState}, mismatch=${verification.mismatch.length}건` +
        `${mismatchPreview ? `: ${mismatchPreview}` : ''})`;
      symbols.push({
        code: refCode,
        runId: refRunId,
        isReference: true,
        status: 'failed',
        qualityState: refQualityState,
        coverageComplete: true,
        barsCount: refOutcome.bars.length,
        pages: refOutcome.pages,
        error: reason,
      });
      return buildReport({
        status: 'FAILED_REFERENCE_CALENDAR_MISMATCH',
        detail: `${reason} — Fail-Closed 정책에 따라 나머지 종목을 일절 수집하지 않고 즉시 중단합니다.`,
        errorCode: 'REFERENCE_CALENDAR_MISMATCH',
        errorMessage: reason,
        exitCode: EX_FAIL,
      });
    }

    symbols.push({
      code: refCode,
      runId: refRunId,
      isReference: true,
      status: 'passed',
      qualityState: refQualityState,
      coverageComplete: true,
      barsCount: refOutcome.bars.length,
      pages: refOutcome.pages,
      error: null,
    });

    // 6) 2단계: 나머지 종목 순차 수집
    for (const code of codes.slice(1)) {
      const midnightCheck = checkMidnightSafety(nowFn, runCaptureDate);
      if (!midnightCheck.ok) {
        throw new AbortSyncLoopError(
          midnightCheck.status,
          midnightCheck.reason,
          midnightCheck.exitCode,
        );
      }

      const runId = buildDeterministicUuid(
        'sync-adjusted-daily',
        code,
        opts.from,
        opts.to,
        'adjusted',
        runCaptureDate,
      );
      try {
        const outcome = await collectSingleSymbol(callApi, {
          code,
          runId,
          from: opts.from,
          to: opts.to,
          expectedDates: opts.expectedDates,
          stepDelayMs: opts.stepDelayMs,
          maxStepsPerSymbol: opts.maxStepsPerSymbol,
          nowFn,
          runCaptureDate,
        });
        const qState = outcome.run?.quality?.state ?? 'failed';
        const passed =
          outcome.error === null &&
          Boolean(outcome.run?.coverageComplete) &&
          qState === 'passed';
        symbols.push({
          code,
          runId,
          isReference: false,
          status: passed ? 'passed' : 'failed',
          qualityState: qState,
          coverageComplete: Boolean(outcome.run?.coverageComplete),
          barsCount: outcome.bars.length,
          pages: outcome.pages,
          error:
            outcome.error ??
            (passed ? null : `수집 품질 상태가 passed가 아닙니다(현재: ${qState}).`),
        });
      } catch (err) {
        // 자정 롤오버/근접 중단, 409 장후 동기화 충돌, 연결 단절은 즉시 전체 루프를 중단한다.
        if (
          err instanceof AbortSyncLoopError ||
          isSyncConflictApiError(err) ||
          (err instanceof DailyApiClientError && err.isConnectionError)
        ) {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        symbols.push({
          code,
          runId,
          isReference: false,
          status: 'failed',
          qualityState: 'failed',
          coverageComplete: false,
          barsCount: 0,
          pages: 0,
          error: errMsg,
        });
      }
    }

    // 7) 수집 완료 후 observed-daily-local 데이터셋 재조회 및 완료 판정
    const dsAfterRes = await callApi<DatasetsResponse>('GET', '/api/research/datasets');
    observedAfter = parseAndExtractObservedDataset(dsAfterRes.data);

    const allSymbolsPassed =
      symbols.length === codes.length &&
      symbols.every((s) => s.status === 'passed' && s.qualityState === 'passed');
    const isStandardPromotionScope =
      !opts.allowShort && codes.length >= MIN_PROMOTION_ASSET_COUNT;

    if (isStandardPromotionScope) {
      const observedPromotionReady =
        observedAfter !== null &&
        observedAfter.datasetKind === 'observed_daily_adjusted' &&
        observedAfter.tradingDays >= MIN_PROMOTION_TRADING_DAYS &&
        observedAfter.assetCount >= MIN_PROMOTION_ASSET_COUNT &&
        observedAfter.promotable === true;

      if (allSymbolsPassed && observedAfter !== null && observedPromotionReady) {
        return buildReport({
          status: 'COMPLETED',
          promotionReady: true,
          detail:
            `장기 수정주가 수집 완료: ${symbols.length}/${codes.length}종목 passed, ` +
            `observed-daily-local=${observedAfter.datasetKind} (${observedAfter.tradingDays}거래일 × ${observedAfter.assetCount}종목, promotable=true).`,
          exitCode: EX_OK,
        });
      }

      const passedCount = symbols.filter((s) => s.status === 'passed').length;
      return buildReport({
        status: 'PARTIAL',
        promotionReady: false,
        detail:
          `장기 수정주가 부분 완료/승격 준비 기준 미충족: ${passedCount}/${codes.length}종목 passed, ` +
          `observed-daily-local=${observedAfter ? `${observedAfter.datasetKind}(${observedAfter.tradingDays}일/${observedAfter.assetCount}종목/promotable=${String(observedAfter.promotable)})` : '없음'}.`,
        exitCode: EX_FAIL,
      });
    }

    const observedAdjustedReady =
      observedAfter !== null && observedAfter.datasetKind === 'observed_daily_adjusted';
    if (allSymbolsPassed && observedAfter !== null && observedAdjustedReady) {
      return buildReport({
        status: 'COMPLETED_PARTIAL_SCOPE',
        promotionReady: false,
        detail:
          `부분/단기 범위 수정주가 수집 완료: ${symbols.length}/${codes.length}종목 passed, ` +
          `observed-daily-local=${observedAfter.datasetKind} (${observedAfter.tradingDays}거래일 × ${observedAfter.assetCount}종목, promotionReady=false).`,
        exitCode: EX_OK,
      });
    }

    const passedCount = symbols.filter((s) => s.status === 'passed').length;
    return buildReport({
      status: 'PARTIAL',
      promotionReady: false,
      detail:
        `부분/단기 범위 수정주가 수집 일부 실패: ${passedCount}/${codes.length}종목 passed, ` +
        `observed-daily-local=${observedAfter ? `${observedAfter.datasetKind}(${observedAfter.tradingDays}일/${observedAfter.assetCount}종목)` : '없음'}.`,
      exitCode: EX_FAIL,
    });
  } catch (err) {
    if (err instanceof AbortSyncLoopError) {
      return buildReport({
        status: err.status,
        detail: err.message,
        errorCode: err.status,
        errorMessage: err.message,
        exitCode: err.exitCode,
      });
    }
    if (isSyncConflictApiError(err)) {
      syncRunning = true;
      return buildReport({
        status: 'SKIPPED_SYNC_RUNNING',
        detail: `수집 도중 장후 시세 동기화 충돌(${err.code})이 감지되어 나머지 종목 호출 없이 즉시 중단합니다(종료 코드 ${EX_TEMPFAIL}): ${err.message}`,
        errorCode: err.code,
        errorMessage: err.message,
        exitCode: EX_TEMPFAIL,
      });
    }
    if (err instanceof DailyApiClientError && err.isConnectionError) {
      return buildReport({
        status: 'SKIPPED_SERVER_UNAVAILABLE',
        detail: `${err.message} (자동 기동 금지, 종료 코드 ${EX_TEMPFAIL})`,
        errorCode: err.code,
        errorMessage: err.message,
        exitCode: EX_TEMPFAIL,
      });
    }
    const errCode =
      err instanceof DailyApiClientError
        ? err.code
        : err instanceof SyncDailyCliError
          ? err.code
          : 'SYNC_DAILY_RUNTIME_ERROR';
    const errMsg = err instanceof Error ? err.message : String(err);
    return buildReport({
      status: 'FAILED',
      detail: `장기 수정주가 수집 실행 오류(${errCode}): ${errMsg}`,
      errorCode: errCode,
      errorMessage: errMsg,
      exitCode: EX_FAIL,
    });
  } finally {
    if (autopilotLock) {
      await autopilotLock.release();
    }
    await kisLock.release();
  }
}

async function runCliMain(argv: readonly string[]): Promise<void> {
  const wantsJson = argv.includes('--json');
  try {
    const opts = parseSyncDailyArgs(argv);
    if (opts.help) {
      process.stdout.write(`${SYNC_ADJUSTED_DAILY_HELP_TEXT}\n`);
      process.exitCode = EX_OK;
      return;
    }
    const report = await runSyncAdjustedDaily(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const passedCount = report.symbols.filter((s) => s.status === 'passed').length;
      const obsSummary = report.observedAfter
        ? `${report.observedAfter.datasetKind}(${report.observedAfter.tradingDays}일/${report.observedAfter.assetCount}종목/promotable=${String(report.observedAfter.promotable)})`
        : report.observedBefore
          ? `${report.observedBefore.datasetKind}(${report.observedBefore.tradingDays}일/${report.observedBefore.assetCount}종목)`
          : 'none';
      process.stdout.write(
        `[sync-adjusted-daily] status=${report.status} range=${report.from}..${report.to} ` +
          `expectedDays=${report.expectedTradingDays} symbols=${passedCount}/${report.codes.length} ` +
          `observed=${obsSummary} exit=${report.exitCode}\n` +
          `${report.detail}\n` +
          `안내: ${report.promotionNotice}\n`,
      );
    }
    process.exitCode = report.exitCode;
  } catch (err) {
    const exitCode = err instanceof SyncDailyCliError ? err.exitCode : EX_FAIL;
    const code = err instanceof SyncDailyCliError ? err.code : 'SYNC_DAILY_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, code, error: message, exitCode }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`[sync-adjusted-daily] ERROR (${code}): ${message}\n`);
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
