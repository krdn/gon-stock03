import { addDays, type DailyPrice } from './market-data.ts';
import {
  KRX_HOLIDAYS_CALENDAR_SHA256,
  KRX_HOLIDAYS_CALENDAR_VERSION,
  KRX_HOLIDAYS_COVERED_YEARS,
  KRX_HOLIDAYS_MAX_YEAR,
  KRX_HOLIDAYS_MIN_YEAR,
  KRX_HOLIDAYS_SOURCE_URL,
  createKrxHolidaySetForYear,
  createKrxHolidaysByYearMap,
  hasKrxWeekdayHoliday,
  isKrxHolidayCoveredYear,
} from './quant/krx-holidays-data.ts';
import type { ExchangeNotice } from './trading-policy.ts';

// KRX 공식 시장 휴장일 및 특별 주식 정규장 스냅샷 (2026~2027 운영 창 · 2022~2027 다년 검증).
// 연도별 공식 평일 휴장일 데이터는 무의존성 단일 원천(`shared/quant/krx-holidays-data.ts`)에서 공유한다.
export const calendarSource = KRX_HOLIDAYS_SOURCE_URL;

// 특별 개장일 정규장 세션 시각 스냅샷:
// - 2026-01-02(연초 개장일 10:00~15:30), 2026-11-19(수능일 10:00~16:30)
// - 2027-01-04(연초 개장일 10:00~15:30), 2027-11-18(2028학년도 수능일 10:00~16:30)
// - 외부 공지(`explicit` / `policy.exchangeNotice` / `KRX_EXCHANGE_NOTICE`) 주입 시 내장 기본값보다 우선하며,
//   `verifyCalendar`에 커스텀 공지 해석기를 주입해 미공지/비공식 출처가 반환되면 여전히 Fail-Closed 차단된다.
/** 공식 정규장 시간 변경 공지 확인이 필수인 KRX 특별 개장일 목록(`YYYY-MM-DD`). */
export const KRX_REQUIRED_SESSION_NOTICE_DATES: readonly string[] = Object.freeze([
  '2026-01-02',
  '2026-11-19',
  '2027-01-04',
  '2027-11-18',
]);
const requiredNotices: readonly string[] = KRX_REQUIRED_SESSION_NOTICE_DATES;
export const isoDay = (day: string) => day.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
export const needsSessionNotice = (iso: string) => requiredNotices.includes(isoDay(iso));

const sessions: readonly ExchangeNotice[] = Object.freeze([
  Object.freeze({ date: '2026-01-02', open: '10:00', close: '15:30', source: calendarSource }),
  Object.freeze({
    date: '2026-11-19',
    open: '10:00',
    close: '16:30',
    source: 'https://kind.krx.co.kr/external/2026/11/05/000141/20261105000216/99303.htm',
  }),
  Object.freeze({ date: '2027-01-04', open: '10:00', close: '15:30', source: calendarSource }),
  Object.freeze({ date: '2027-11-18', open: '10:00', close: '16:30', source: calendarSource }),
]);

interface ParsedCalendarDay {
  iso: string;
  ymd: string;
  year: number;
  mmdd: string;
  weekday: number;
}

function parseValidCalendarDay(day: string): ParsedCalendarDay | null {
  if (typeof day !== 'string') return null;
  const iso = isoDay(day.trim());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
    return null;
  }
  const year = Number(iso.slice(0, 4));
  const mmdd = `${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  return {
    iso,
    ymd: `${iso.slice(0, 4)}${mmdd}`,
    year,
    mmdd,
    weekday: parsed.getUTCDay(),
  };
}

/**
 * 실시간·자율운용·일봉 동기화가 활성 허용하는 운영 KRX 달력 연도 범위.
 * - 2025년은 미포함(기존 `previousKrxTradingDay('2026-01-02') === null` 및 `verifyCalendar('20251118',...) === false` 보존).
 * - 2026년은 유지(2027년 1월 초 `previousKrxTradingDay`·실시간 일봉 룩백·30일 동기화 창 무중단 전환 보장).
 */
export const KRX_OPERATIONAL_YEARS = [2026, 2027] as const;

/** 지정 연도(`number`) 또는 일자(`YYYYMMDD` / `YYYY-MM-DD`)가 운영 KRX 달력 스냅샷(`2026~2027`) 범위인지 판정한다. */
export function isCalendarSnapshotFresh(yearOrDay: number | string): boolean {
  if (typeof yearOrDay === 'number') {
    return (
      Number.isInteger(yearOrDay) &&
      (KRX_OPERATIONAL_YEARS as readonly number[]).includes(yearOrDay)
    );
  }
  const parsed = parseValidCalendarDay(yearOrDay);
  return (
    parsed !== null && (KRX_OPERATIONAL_YEARS as readonly number[]).includes(parsed.year)
  );
}

export const CALENDAR_VERIFIED_THROUGH = '2027-12-31';
export const CALENDAR_WARNING_DAYS = 30;
/** 2028+ Fail-Closed 전면 차단을 예방하기 위한 차기 연도(2028년) KRX 달력 스냅샷 사전 갱신 목표 기한(`YYYY-MM`). */
export const KRX_NEXT_YEAR_SNAPSHOT_RENEWAL_DEADLINE_YM = '2027-11' as const;

export interface CalendarFreshnessStatus {
  fresh: boolean;
  daysRemaining: number;
  warning: string | null;
}

/**
 * 기준일(`YYYYMMDD` 또는 `YYYY-MM-DD`)에 대해 KRX 거래일 달력 스냅샷의 신선도와 연말 만료 임박 경고를 판정한다.
 * - 미검증 연도(`!isCalendarSnapshotFresh(year)`) 또는 비정상 날짜이면 `fresh: false`를 반환한다.
 * - 만료일(`2027-12-31`)까지 `30일` 이내(`2027-12-01` 이후)이면 `fresh: true`와 함께 `warning` 문구를 반환한다.
 */
export function checkCalendarFreshness(day: string): CalendarFreshnessStatus {
  const parsed = parseValidCalendarDay(day);
  const rawIso = typeof day === 'string' ? isoDay(day.trim()) : '';
  const rawYear = /^\d{4}/.test(rawIso) ? Number(rawIso.slice(0, 4)) : NaN;
  if (!parsed || !isCalendarSnapshotFresh(parsed.year)) {
    const displayYear = parsed ? parsed.year : Number.isInteger(rawYear) ? rawYear : '해당';
    return {
      fresh: false,
      daysRemaining: -1,
      warning: `KRX 거래일 달력 스냅샷(${CALENDAR_VERIFIED_THROUGH} 기준)이 ${displayYear}년 거래일을 검증하지 못했습니다. 달력 갱신 전까지 자율 운용을 정지합니다.`,
    };
  }
  const dayMs = Date.parse(`${parsed.iso}T00:00:00Z`);
  const expiryMs = Date.parse(`${CALENDAR_VERIFIED_THROUGH}T00:00:00Z`);
  const daysRemaining = Math.floor((expiryMs - dayMs) / 86_400_000);
  if (daysRemaining <= CALENDAR_WARNING_DAYS) {
    return {
      fresh: true,
      daysRemaining,
      warning: `KRX 거래일 달력 스냅샷 만료(${CALENDAR_VERIFIED_THROUGH})가 ${Math.max(0, daysRemaining)}일 남았습니다. 연말 전 차기 연도 휴장일 스냅샷을 갱신하세요.`,
    };
  }
  return {
    fresh: true,
    daysRemaining,
    warning: null,
  };
}

export const krxSessionNotice = (day: string) => sessions.find((s) => s.date === isoDay(day));

/** KRX 특별 개장·정규장 공지 출처로 허용되는 공식 도메인 정규식. */
export const OFFICIAL_KRX_NOTICE_HOST_PATTERN =
  /^(?:(?:kind|global|www)\.krx\.co\.kr|securities\.koreainvestment\.com)$/;

/**
 * KRX 특별 개장일 공지 출처 URL이 공식 HTTPS 도메인 규약(`kind.krx.co.kr`, `global.krx.co.kr`,
 * `www.krx.co.kr`, `securities.koreainvestment.com`, 자격증명 미포함)을 만족하는지 검증한다.
 */
export function isOfficialKrxNoticeUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  return OFFICIAL_KRX_NOTICE_HOST_PATTERN.test(parsed.hostname);
}

/**
 * 지정 일자(`YYYYMMDD` 또는 `YYYY-MM-DD`)에 대해 전달된 `ExchangeNotice`가 날짜·시각(`HH:MM`, `open < close`)·공식 HTTPS 출처 및
 * 2026-11-19 불변식을 만족하는지 검증한다.
 */
export function isValidSessionNoticeForDay(
  day: string,
  notice?: ExchangeNotice,
): notice is ExchangeNotice {
  const parsed = parseValidCalendarDay(day);
  if (!parsed || !notice) return false;
  if (notice.date !== parsed.iso) return false;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(notice.open)) return false;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(notice.close)) return false;
  if (!(notice.open < notice.close)) return false;
  if (!isOfficialKrxNoticeUrl(notice.source)) return false;
  if (parsed.iso === '2026-11-19' && (notice.open !== '10:00' || notice.close !== '16:30')) {
    return false;
  }
  return true;
}

export function hasValidSessionNotice(
  day: string,
  notice: (day: string) => ExchangeNotice | undefined,
): boolean {
  const parsed = parseValidCalendarDay(day);
  if (!parsed) return false;
  return isValidSessionNoticeForDay(parsed.iso, notice(parsed.iso));
}

/**
 * 우선순위 후보(`explicit` → `timingPolicy.exchangeNotice` → `KRX_EXCHANGE_NOTICE` 환경변수 등) 중
 * 해당 일자에 유효한 첫 공지를 반환하고, 없으면 내장 확정 `sessions`를 조회한다.
 */
export function resolveSessionNotice(
  day: string,
  ...candidates: (ExchangeNotice | undefined)[]
): ExchangeNotice | undefined {
  const parsed = parseValidCalendarDay(day);
  if (!parsed) return undefined;
  for (const candidate of candidates) {
    if (isValidSessionNoticeForDay(parsed.iso, candidate)) {
      return candidate;
    }
  }
  const builtin = krxSessionNotice(parsed.iso);
  return isValidSessionNoticeForDay(parsed.iso, builtin) ? builtin : undefined;
}

/**
 * 지정 일자의 확정된 KRX 정규장 개장·폐장 시각(`{ open, close }`)을 반환한다.
 * - KRX 거래일이 아니거나(`!isKrxTradingDay`), 공지 필수 특수일(`requiredNotices`: `2027-01-04`, `2027-11-18` 등)인데
 *   내장 확정 `sessions`와 유효 외부 `notice`가 모두 없으면 Fail-Closed로 `null`을 반환한다.
 */
export function resolveConfirmedKrxHours(
  day: string,
  notice?: ExchangeNotice,
): { open: string; close: string } | null {
  if (!isKrxTradingDay(day)) return null;
  const resolved = resolveSessionNotice(day, notice);
  if (needsSessionNotice(day) && !resolved) return null;
  return resolved ? { open: resolved.open, close: resolved.close } : { open: '09:00', close: '15:30' };
}

/** 지정 일자가 거래일이며(필수 특수일인 경우 유효 공지까지 포함해) 정규장 세션 시각이 확정되었는지 반환한다. */
export function hasConfirmedKrxSession(day: string, notice?: ExchangeNotice): boolean {
  return resolveConfirmedKrxHours(day, notice) !== null;
}

export function isKrxTradingDay(day: string): boolean {
  const parsed = parseValidCalendarDay(day);
  if (!parsed) return false;
  if (!isCalendarSnapshotFresh(parsed.year)) return false;
  if (parsed.weekday < 1 || parsed.weekday > 5) return false;
  return !hasKrxWeekdayHoliday(parsed.year, parsed.mmdd);
}

const MIN_OPERATIONAL_YEAR = KRX_OPERATIONAL_YEARS[0];
const MAX_OPERATIONAL_YEAR = KRX_OPERATIONAL_YEARS[KRX_OPERATIONAL_YEARS.length - 1];

function areAllOperationalYearsFresh(fromYear: number, toYear: number): boolean {
  if (fromYear > toYear) return false;
  for (let year = fromYear; year <= toYear; year += 1) {
    if (!isCalendarSnapshotFresh(year)) return false;
  }
  return true;
}

export function krxTradingDates(from: string, to: string): string[] {
  const start = parseValidCalendarDay(from);
  const end = parseValidCalendarDay(to);
  if (!start || !end || start.ymd > end.ymd) return [];
  if (start.year > MAX_OPERATIONAL_YEAR || end.year < MIN_OPERATIONAL_YEAR) return [];
  const dates: string[] = [];
  for (let day = start.ymd; day <= end.ymd; day = addDays(day, 1)) {
    if (isKrxTradingDay(day)) dates.push(day);
  }
  return dates;
}

export function verifyCalendar(
  from: string,
  to: string,
  bars: Pick<DailyPrice, 'date' | 'volume'>[],
  notice = krxSessionNotice,
) {
  const start = parseValidCalendarDay(from);
  const end = parseValidCalendarDay(to);
  const validRange = Boolean(start && end && start.ymd <= end.ymd);
  const expected = new Set(validRange && start && end ? krxTradingDates(start.ymd, end.ymd) : []);
  const actual = new Set(bars.filter((b) => b.volume > 0).map((b) => b.date));
  const mismatch = [
    ...[...expected].filter((day) => !actual.has(day)),
    ...[...actual].filter((day) => !expected.has(day)),
  ].sort();
  const verified =
    expected.size > 0 &&
    Boolean(start && end && areAllOperationalYearsFresh(start.year, end.year)) &&
    requiredNotices.every(
      (day) => !start || !end || day < start.iso || day > end.iso || hasValidSessionNotice(day, notice),
    ) &&
    mismatch.length === 0;
  return { dates: [...expected], mismatch, verified };
}

/** 다년 과거 KRX 거래일 스냅샷 지원 연도 범위(2022~2027). */
export const KRX_HISTORICAL_MIN_YEAR = KRX_HOLIDAYS_MIN_YEAR;
export const KRX_HISTORICAL_MAX_YEAR = KRX_HOLIDAYS_MAX_YEAR;
export const KRX_HISTORICAL_COVERED_YEARS = KRX_HOLIDAYS_COVERED_YEARS;

/** 다년 과거 KRX 휴장일 스냅샷 공식 출처·버전·결정론 SHA-256 해시. */
export const historicalCalendarSource = calendarSource;
export const KRX_HISTORICAL_CALENDAR_VERSION = KRX_HOLIDAYS_CALENDAR_VERSION;
export const KRX_HISTORICAL_CALENDAR_SHA256 = KRX_HOLIDAYS_CALENDAR_SHA256;

/**
 * 2022~2027 연도별 공식 KRX 평일 휴장일(MMDD) 스냅샷(단일 원천으로부터 생성된 방어적 복제본).
 * - 외부에서 강제 캐스팅으로 변이되어도 `shared/quant/krx-holidays-data.ts` 내부 비공개 저장소는 영향받지 않는다.
 */
export const KRX_HISTORICAL_HOLIDAYS_BY_YEAR: Readonly<Record<number, ReadonlySet<string>>> =
  createKrxHolidaysByYearMap();

/** 지정 연도의 KRX 평일 휴장일(MMDD) 복제 Set을 반환한다(내부 저장소 불변성 보존). */
export function getKrxHolidaysForYear(year: number): ReadonlySet<string> {
  return createKrxHolidaySetForYear(year);
}

/** 지정 연도가 2022~2027 공식 KRX 과거 휴장일 스냅샷 커버 범위인지 반환한다. */
export function isHistoricalCalendarYearCovered(year: number): boolean {
  return isKrxHolidayCoveredYear(year);
}

/**
 * 지정 일자(`YYYYMMDD` 또는 `YYYY-MM-DD`)가 2022~2027 공식 KRX 거래일인지 판정한다.
 * - 미커버 연도·비정상 날짜·주말·해당 연도 휴장일은 모두 `false`를 반환한다.
 */
export function isKrxHistoricalTradingDay(day: string): boolean {
  const parsed = parseValidCalendarDay(day);
  if (!parsed) return false;
  if (!isHistoricalCalendarYearCovered(parsed.year)) return false;
  if (parsed.weekday < 1 || parsed.weekday > 5) return false;
  return !hasKrxWeekdayHoliday(parsed.year, parsed.mmdd);
}

function areAllHistoricalYearsCovered(fromYear: number, toYear: number): boolean {
  if (fromYear > toYear) return false;
  for (let year = fromYear; year <= toYear; year += 1) {
    if (!isHistoricalCalendarYearCovered(year)) return false;
  }
  return true;
}

/**
 * 2022~2027 커버 범위 내에서 `[from, to]` 구간(`YYYYMMDD` 또는 `YYYY-MM-DD`)의 KRX 거래일 목록(`YYYYMMDD[]`)을 반환한다.
 * - 날짜 형식 오류, 역전 구간(`from > to`), 미커버 연도가 하나라도 포함되면 빈 배열을 반환한다.
 */
export function krxHistoricalTradingDates(from: string, to: string): string[] {
  const start = parseValidCalendarDay(from);
  const end = parseValidCalendarDay(to);
  if (!start || !end || start.ymd > end.ymd) return [];
  if (!areAllHistoricalYearsCovered(start.year, end.year)) return [];
  const dates: string[] = [];
  for (let day = start.ymd; day <= end.ymd; day = addDays(day, 1)) {
    if (isKrxHistoricalTradingDay(day)) dates.push(day);
  }
  return dates;
}

export interface HistoricalCalendarVerification {
  dates: string[];
  mismatch: string[];
  verified: boolean;
  source: string;
  coveredYears: number[];
}

/**
 * 2022~2027 다년 구간에 대해 기대 KRX 거래일과 기준 종목 일봉(`volume > 0`)을 양방향 대조 검증한다.
 * - 양끝 및 중간 모든 연도가 2022~2027 스냅샷 커버 범위여야 하며, 누락·초과 거래일이 0건일 때만 `verified: true`를 반환한다.
 */
export function verifyHistoricalCalendar(
  from: string,
  to: string,
  bars: Pick<DailyPrice, 'date' | 'volume'>[],
): HistoricalCalendarVerification {
  const start = parseValidCalendarDay(from);
  const end = parseValidCalendarDay(to);
  const allYearsCovered = Boolean(
    start && end && start.ymd <= end.ymd && areAllHistoricalYearsCovered(start.year, end.year),
  );
  const expected = new Set(
    allYearsCovered && start && end ? krxHistoricalTradingDates(start.ymd, end.ymd) : [],
  );
  const actual = new Set(bars.filter((b) => b.volume > 0).map((b) => b.date));
  const mismatch = [
    ...[...expected].filter((day) => !actual.has(day)),
    ...[...actual].filter((day) => !expected.has(day)),
  ].sort();
  const verified = expected.size > 0 && allYearsCovered && mismatch.length === 0;
  return {
    dates: [...expected],
    mismatch,
    verified,
    source: calendarSource,
    coveredYears: [...KRX_HISTORICAL_COVERED_YEARS],
  };
}
