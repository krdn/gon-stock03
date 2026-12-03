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
