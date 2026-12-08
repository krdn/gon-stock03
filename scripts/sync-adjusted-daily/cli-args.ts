/**
 * CLI 인자 파싱·KST 시계·자정 경계 가드·루프백/엔드포인트/경로 보안 검증 (`scripts/sync-adjusted-daily/cli-args.ts`).
 * - SSRF·비루프백·프론트엔드 포트·심볼릭 링크·보호 경로·종목코드 스키마를 Fail-Closed 사전 검증한다.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  KRX_HISTORICAL_MAX_YEAR,
  KRX_HISTORICAL_MIN_YEAR,
  isHistoricalCalendarYearCovered,
  isKrxHistoricalTradingDay,
  krxHistoricalTradingDates,
  krxSessionNotice,
} from '../../shared/krx-calendar.ts';
import { addDays } from '../../shared/market-data.ts';
import { assertSafeLockPath, isPathInsideDir } from './lock.ts';
import {
  CA_SIX_DIGIT_CODE_RE,
  DEFAULT_BACKEND_PORT,
  DEFAULT_BASE_URL,
  DEFAULT_CROSS_CHECK_TOLERANCE,
  DEFAULT_KIS_LOCK_PATH,
  DEFAULT_MAX_STEPS_PER_SYMBOL,
  DEFAULT_REFERENCE_CODE,
  DEFAULT_STEP_DELAY_MS,
  DEFAULT_SYNC_CODES,
  DEFAULT_YEARS,
  EX_TEMPFAIL,
  EX_USAGE,
  FORBIDDEN_PATH_TOKENS,
  LOOPBACK_HOSTS,
  MAX_CROSS_CHECK_TOLERANCE,
  MAX_DAILY_RANGE_DAYS,
  MAX_STEP_DELAY_MS,
  MAX_STEPS_UPPER_BOUND,
  MAX_YEARS,
  MIDNIGHT_GUARD_MINUTES,
  MIN_PROMOTION_TRADING_DAYS,
  MIN_SHORT_YEARS,
  MIN_STANDARD_YEARS,
  NORMAL_CLOSE_BUFFER_MINUTES,
  SAFE_JSON_BASENAME_RE,
  SYMBOL_CODE_RE,
  SyncDailyCliError,
  YMD_RE,
  type KstClockParts,
  type MidnightSafetyCheckResult,
  type SyncAdjustmentMode,
  type SyncDailyCliOptions,
} from './types.ts';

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

/** `--adjustment` 값을 엄격 검증한다(`adjusted`, `raw`, `both` 외 즉시 Fail-Closed 거부). */
export function parseSyncAdjustment(raw: unknown): SyncAdjustmentMode {
  if (raw === 'adjusted' || raw === 'raw' || raw === 'both') {
    return raw;
  }
  throw new SyncDailyCliError(
    'INVALID_ADJUSTMENT',
    `--adjustment는 adjusted, raw, both 중 하나여야 합니다(입력: '${String(raw)}').`,
    EX_USAGE,
  );
}

function assertSafeLocalJsonPath(
  rawPath: string,
  cwd: string,
  label: string,
  requireLocalSubdir: boolean,
): string {
  if (!rawPath || rawPath !== rawPath.trim() || rawPath.includes('\0')) {
    throw new SyncDailyCliError('INVALID_JSON_PATH', `${label} 경로가 유효하지 않습니다.`, EX_USAGE);
  }

  const resolvedCwd = path.resolve(cwd);
  const resolvedRealCwd = existsSync(resolvedCwd) ? realpathSync(resolvedCwd) : resolvedCwd;
  const allowedBaseAlias = requireLocalSubdir ? path.join(resolvedCwd, '.local') : resolvedCwd;
  const allowedBaseReal = requireLocalSubdir ? path.join(resolvedRealCwd, '.local') : resolvedRealCwd;
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(resolvedCwd, rawPath);

  const inAlias = isPathInsideDir(resolved, allowedBaseAlias);
  const inReal = isPathInsideDir(resolved, allowedBaseReal);
  if (!inAlias && !inReal) {
    throw new SyncDailyCliError(
      'FORBIDDEN_JSON_PATH',
      `${label} 경로는 반드시 ${allowedBaseAlias} 내부여야 합니다(입력: ${rawPath}).`,
      EX_USAGE,
    );
  }

  const containmentBase = inAlias ? allowedBaseAlias : allowedBaseReal;
  const relInsideBase = path.relative(containmentBase, resolved);
  for (const seg of relInsideBase.split(path.sep)) {
    const low = seg.toLowerCase();
    for (const forbidden of FORBIDDEN_PATH_TOKENS) {
      if (low === forbidden || low.includes(forbidden)) {
        throw new SyncDailyCliError(
          'FORBIDDEN_PROTECTED_PATH',
          `${label} 경로에 보호 대상 파일/확장자('${forbidden}')는 사용할 수 없습니다: ${rawPath}`,
          EX_USAGE,
        );
      }
    }
  }

  const baseName = path.basename(resolved);
  if (requireLocalSubdir ? !SAFE_JSON_BASENAME_RE.test(baseName) : !baseName.toLowerCase().endsWith('.json')) {
    throw new SyncDailyCliError(
      'INVALID_JSON_FILENAME',
      `${label} 파일명은 .json 확장자의 안전한 파일명이어야 합니다(입력: ${baseName}).`,
      EX_USAGE,
    );
  }

  const expectedRealBase = existsSync(allowedBaseReal) ? realpathSync(allowedBaseReal) : allowedBaseReal;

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
      if (st.isSymbolicLink()) {
        throw new SyncDailyCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 상위 경로에 심볼릭 링크는 허용되지 않습니다: ${dirCandidate}`,
          EX_USAGE,
        );
      }
      if (!st.isDirectory()) {
        throw new SyncDailyCliError(
          'FORBIDDEN_FILE_TYPE',
          `${label} 상위 경로가 디렉터리가 아닙니다: ${dirCandidate}`,
          EX_USAGE,
        );
      }
      const realDir = realpathSync(dirCandidate);
      if (realDir !== expectedRealBase && !isPathInsideDir(realDir, expectedRealBase)) {
        throw new SyncDailyCliError(
          'FORBIDDEN_SYMLINK_PATH',
          `${label} 실제 경로가 허용된 디렉터리 외부를 가리킵니다: ${realDir}`,
          EX_USAGE,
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
        EX_USAGE,
      );
    }
    if (!st.isFile()) {
      throw new SyncDailyCliError(
        'FORBIDDEN_FILE_TYPE',
        `${label} 대상은 일반 파일이어야 합니다: ${resolved}`,
        EX_USAGE,
      );
    }
  } catch (err) {
    if (err instanceof SyncDailyCliError) throw err;
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code !== 'ENOENT') throw err;
  }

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
      `${label} 실제 상위 경로가 허용된 디렉터리 외부를 가리킵니다: ${realParentDir}`,
      EX_USAGE,
    );
  }

  return path.join(realParentDir, baseName);
}

/** `--events-file` 로컬 독립 공시 이벤트 JSON 경로의 격리·확장자·심볼릭 링크 안전성을 검증한다. */
export function assertSafeEventsFilePath(rawPath: string, cwd: string): string {
  return assertSafeLocalJsonPath(rawPath, cwd, '--events-file', false);
}

/** `--cross-check-out` 로컬 교차검증 관측치 출력 경로(`<cwd>/.local/*.json` 전용)를 검증한다. */
export function assertSafeCrossCheckOutPath(rawPath: string, cwd: string): string {
  return assertSafeLocalJsonPath(rawPath, cwd, '--cross-check-out', true);
}

/** 기업행위 원장 및 교차검증 호환 경로에서 종목코드가 6자리 숫자(`/^\d{6}$/`)인지 검증한다. */
export function assertCorporateActionSixDigitCodes(
  codes: readonly string[],
  contextLabel: string,
): void {
  for (const code of codes) {
    if (!CA_SIX_DIGIT_CODE_RE.test(code)) {
      throw new SyncDailyCliError(
        'INVALID_CORPORATE_ACTION_CODE',
        `${contextLabel} 종목코드('${code}')는 기업행위 원장 스키마와 일치하는 6자리 숫자여야 합니다.`,
        EX_USAGE,
      );
    }
  }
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
      adjustment: 'adjusted',
      eventsFile: null,
      crossCheckTolerance: DEFAULT_CROSS_CHECK_TOLERANCE,
      crossCheckOutPath: null,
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
  let adjustment: SyncAdjustmentMode = 'adjusted';
  let eventsFileRaw: string | null = null;
  let crossCheckTolerance = DEFAULT_CROSS_CHECK_TOLERANCE;
  let crossCheckToleranceExplicit = false;
  let crossCheckOutRaw: string | null = null;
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
    if (arg === '--adjustment') {
      adjustment = parseSyncAdjustment(takeValue(arg, i));
      i += 1;
      continue;
    }
    if (arg === '--events-file') {
      eventsFileRaw = takeValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === '--cross-check-tolerance') {
      const val = takeValue(arg, i);
      i += 1;
      const parsed = Number(val);
      if (
        val.trim().length === 0 ||
        !Number.isFinite(parsed) ||
        parsed <= 0 ||
        parsed > MAX_CROSS_CHECK_TOLERANCE
      ) {
        throw new SyncDailyCliError(
          'INVALID_CROSS_CHECK_TOLERANCE',
          `--cross-check-tolerance는 (0, ${MAX_CROSS_CHECK_TOLERANCE}] 범위의 양수여야 합니다: ${val}`,
        );
      }
      crossCheckTolerance = parsed;
      crossCheckToleranceExplicit = true;
      continue;
    }
    if (arg === '--cross-check-out') {
      crossCheckOutRaw = takeValue(arg, i);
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

  if (adjustment !== 'both') {
    if (eventsFileRaw !== null) {
      throw new SyncDailyCliError(
        'INVALID_EVENTS_FILE_MODE',
        '--events-file 옵션은 --adjustment both 모드에서만 사용할 수 있습니다.',
      );
    }
    if (crossCheckToleranceExplicit) {
      throw new SyncDailyCliError(
        'INVALID_CROSS_CHECK_TOLERANCE_MODE',
        '--cross-check-tolerance 옵션은 --adjustment both 모드에서만 사용할 수 있습니다.',
      );
    }
    if (crossCheckOutRaw !== null) {
      throw new SyncDailyCliError(
        'INVALID_CROSS_CHECK_OUT_MODE',
        '--cross-check-out 옵션은 --adjustment both 모드에서만 사용할 수 있습니다.',
      );
    }
  }

  const baseUrl = validateLoopbackDailyBaseUrl(baseUrlRaw);
  const codes = parseAndNormalizeCodes(codesRaw);
  if (adjustment === 'both') {
    assertCorporateActionSixDigitCodes(codes, '--adjustment both');
  }
  const eventsFile = eventsFileRaw !== null ? assertSafeEventsFilePath(eventsFileRaw, cwd) : null;
  const crossCheckOutPath =
    crossCheckOutRaw !== null ? assertSafeCrossCheckOutPath(crossCheckOutRaw, cwd) : null;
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
    adjustment,
    eventsFile,
    crossCheckTolerance,
    crossCheckOutPath,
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
