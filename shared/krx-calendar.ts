import { addDays, type DailyPrice } from './market-data.ts';
import type { ExchangeNotice } from './trading-policy.ts';

// 2026-11-27 snapshot of KRX market holidays and special equity sessions.
export const calendarSource = 'https://global.krx.co.kr/contents/GLB/05/0501/0501110000/GLB0501110000.jsp';
const holidays = new Set(
  '0101 0216 0217 0218 0302 0501 0505 0525 0603 0717 0817 0924 0925 1005 1009 1225 1231'.split(' '),
);
// Keep the required dates even when the exchange notice itself is unavailable.
const requiredNotices = ['2026-01-02', '2026-11-19'];
export const needsSessionNotice = (iso: string) => requiredNotices.includes(iso);
const sessions: ExchangeNotice[] = [
  { date: '2026-01-02', open: '10:00', close: '15:30', source: calendarSource },
  {
    date: '2026-11-19',
    open: '10:00',
    close: '16:30',
    source: 'https://kind.krx.co.kr/external/2026/11/05/000141/20261105000216/99303.htm',
  },
];
export const isoDay = (day: string) => day.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
export const isCalendarSnapshotFresh = (year: number) => year === 2026;
export const CALENDAR_VERIFIED_THROUGH = '2026-12-31';
export const CALENDAR_WARNING_DAYS = 30;

export interface CalendarFreshnessStatus {
  fresh: boolean;
  daysRemaining: number;
  warning: string | null;
}

/**
 * 기준일(`YYYYMMDD` 또는 `YYYY-MM-DD`)에 대해 KRX 거래일 달력 스냅샷의 신선도와 연말 만료 임박 경고를 판정한다.
 * - 미검증 연도(`!isCalendarSnapshotFresh(year)`)이면 `fresh: false`를 반환한다.
 * - 만료일(`2026-12-31`)까지 `30일` 이내이면 `fresh: true`와 함께 `warning` 문구를 반환한다.
 */
export function checkCalendarFreshness(day: string): CalendarFreshnessStatus {
  const iso = isoDay(day);
  const year = Number(iso.slice(0, 4));
  const dayMs = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isInteger(year) || !Number.isFinite(dayMs) || !isCalendarSnapshotFresh(year)) {
    return {
      fresh: false,
      daysRemaining: -1,
      warning: `KRX 거래일 달력 스냅샷(${CALENDAR_VERIFIED_THROUGH} 기준)이 ${Number.isInteger(year) ? year : '해당'}년 거래일을 검증하지 못했습니다. 달력 갱신 전까지 자율 운용을 정지합니다.`,
    };
  }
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
export function isKrxTradingDay(day: string) {
  const iso = isoDay(day),
    weekday = new Date(iso + 'T00:00:00Z').getUTCDay();
  return (
    isCalendarSnapshotFresh(Number(iso.slice(0, 4))) &&
    weekday >= 1 &&
    weekday <= 5 &&
    !holidays.has(iso.slice(5).replace('-', ''))
  );
}
export function krxTradingDates(from: string, to: string) {
  const dates: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) if (isKrxTradingDay(day)) dates.push(day);
  return dates;
}
export function verifyCalendar(
  from: string,
  to: string,
  bars: Pick<DailyPrice, 'date' | 'volume'>[],
  notice = krxSessionNotice,
) {
  const expected = new Set(krxTradingDates(from, to)),
    actual = new Set(bars.filter((b) => b.volume > 0).map((b) => b.date));
  const mismatch = [
    ...[...expected].filter((day) => !actual.has(day)),
    ...[...actual].filter((day) => !expected.has(day)),
  ].sort();
  const verified =
    expected.size > 0 &&
    [from, to].every((d) => isCalendarSnapshotFresh(Number(d.slice(0, 4)))) &&
    requiredNotices.every(day => day < isoDay(from) || day > isoDay(to) || notice(day)?.date === day) &&
    mismatch.length === 0;
  return { dates: [...expected], mismatch, verified };
}

/** 다년 과거 KRX 거래일 스냅샷 지원 연도 범위(2022~2026). */
export const KRX_HISTORICAL_MIN_YEAR = 2022;
export const KRX_HISTORICAL_MAX_YEAR = 2026;
export const KRX_HISTORICAL_COVERED_YEARS = [2022, 2023, 2024, 2025, 2026] as const;

/** 다년 과거 KRX 휴장일 스냅샷 공식 출처·버전·결정론 SHA-256 해시. */
export const historicalCalendarSource = calendarSource;
export const KRX_HISTORICAL_CALENDAR_VERSION = 'krx-historical-holidays-2022-2026-v1';
export const KRX_HISTORICAL_CALENDAR_SHA256 =
  'fdfad022a90d56398fdde3688a14bf1d6c509bb263be41033fd58f0da4166106';

/**
 * 모듈 비공개 2022~2026 공식 KRX 평일 휴장일(MMDD) 내부 저장소.
 * - 외부로 export된 `KRX_HISTORICAL_HOLIDAYS_BY_YEAR`의 Set이 강제 캐스팅으로 변이되어도
 *   내부 거래일·휴장일 판정은 절대 영향받지 않도록 연도별 독립 Set으로 완전 격리한다.
 */
const INTERNAL_KRX_HOLIDAYS_BY_YEAR: Readonly<Record<number, ReadonlySet<string>>> = Object.freeze({
  2022: new Set(
    '0131 0201 0202 0301 0309 0505 0601 0606 0815 0909 0912 1003 1010 1230'.split(' '),
  ),
  2023: new Set(
    '0123 0124 0301 0501 0505 0529 0606 0815 0928 0929 1002 1003 1009 1225 1229'.split(' '),
  ),
  2024: new Set(
    '0101 0209 0212 0301 0410 0501 0506 0515 0606 0815 0916 0917 0918 1001 1003 1009 1225 1231'.split(
      ' ',
    ),
  ),
  2025: new Set(
    '0101 0127 0128 0129 0130 0303 0501 0505 0506 0603 0606 0815 1003 1006 1007 1008 1009 1225 1231'.split(
      ' ',
    ),
  ),
  2026: new Set(holidays),
});

/**
 * 2022~2026 연도별 공식 KRX 평일 휴장일(MMDD) 스냅샷(내부 저장소와 분리된 방어적 복제본).
 * - 2022(14일, 246거래일): 설연휴, 3·1절, 20대 대선(0309), 어린이날, 8회 지선(0601), 현충일, 광복절, 추석연휴, 개천절, 한글날 대체공휴일(1010), 연말휴장일(1230)
 * - 2023(15일, 245거래일): 설연휴, 3·1절, 근로자의날, 어린이날, 부처님오신날 대체공휴일(0529), 현충일, 광복절, 추석연휴, 임시공휴일(1002), 개천절, 한글날, 성탄절, 연말휴장일(1229)
 * - 2024(18일, 244거래일): 신정, 설연휴, 3·1절, 22대 총선(0410), 근로자의날, 어린이날 대체공휴일(0506), 부처님오신날(0515), 현충일, 광복절, 추석연휴, 국군의날 임시공휴일(1001), 개천절, 한글날, 성탄절, 연말휴장일(1231)
 * - 2025(19일, 242거래일): 신정, 임시공휴일(0127), 설연휴, 3·1절 대체공휴일(0303), 근로자의날, 어린이날, 부처님오신날 대체공휴일(0506), 21대 대선(0603), 현충일, 광복절, 개천절, 추석연휴·대체공휴일(1006~1008), 한글날, 성탄절, 연말휴장일(1231)
 * - 2026(17일, 244거래일): 기존 2026 스냅샷(`holidays`)과 분리된 독립 복제 Set
 */
export const KRX_HISTORICAL_HOLIDAYS_BY_YEAR: Readonly<Record<number, ReadonlySet<string>>> =
  Object.freeze({
    2022: new Set(INTERNAL_KRX_HOLIDAYS_BY_YEAR[2022]),
    2023: new Set(INTERNAL_KRX_HOLIDAYS_BY_YEAR[2023]),
    2024: new Set(INTERNAL_KRX_HOLIDAYS_BY_YEAR[2024]),
    2025: new Set(INTERNAL_KRX_HOLIDAYS_BY_YEAR[2025]),
    2026: new Set(INTERNAL_KRX_HOLIDAYS_BY_YEAR[2026]),
  });

/** 지정 연도의 KRX 평일 휴장일(MMDD) 복제 Set을 반환한다(내부 저장소 불변성 보존). */
export function getKrxHolidaysForYear(year: number): ReadonlySet<string> {
  const internal = INTERNAL_KRX_HOLIDAYS_BY_YEAR[year];
  return internal ? new Set(internal) : new Set();
}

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

/** 지정 연도가 2022~2026 공식 KRX 과거 휴장일 스냅샷 커버 범위인지 반환한다. */
export function isHistoricalCalendarYearCovered(year: number): boolean {
  return Number.isInteger(year) && year >= KRX_HISTORICAL_MIN_YEAR && year <= KRX_HISTORICAL_MAX_YEAR;
}

/**
 * 지정 일자(`YYYYMMDD` 또는 `YYYY-MM-DD`)가 2022~2026 공식 KRX 거래일인지 판정한다.
 * - 미커버 연도·비정상 날짜·주말·해당 연도 휴장일은 모두 `false`를 반환한다.
 */
export function isKrxHistoricalTradingDay(day: string): boolean {
  const parsed = parseValidCalendarDay(day);
  if (!parsed) return false;
  if (!isHistoricalCalendarYearCovered(parsed.year)) return false;
  if (parsed.weekday < 1 || parsed.weekday > 5) return false;
  const yearHolidays = INTERNAL_KRX_HOLIDAYS_BY_YEAR[parsed.year];
  return Boolean(yearHolidays && !yearHolidays.has(parsed.mmdd));
}

function areAllHistoricalYearsCovered(fromYear: number, toYear: number): boolean {
  if (fromYear > toYear) return false;
  for (let year = fromYear; year <= toYear; year += 1) {
    if (!isHistoricalCalendarYearCovered(year)) return false;
  }
  return true;
}

/**
 * 2022~2026 커버 범위 내에서 `[from, to]` 구간(`YYYYMMDD` 또는 `YYYY-MM-DD`)의 KRX 거래일 목록(`YYYYMMDD[]`)을 반환한다.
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
 * 2022~2026 다년 구간에 대해 기대 KRX 거래일과 기준 종목 일봉(`volume > 0`)을 양방향 대조 검증한다.
 * - 양끝 및 중간 모든 연도가 2022~2026 스냅샷 커버 범위여야 하며, 누락·초과 거래일이 0건일 때만 `verified: true`를 반환한다.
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
