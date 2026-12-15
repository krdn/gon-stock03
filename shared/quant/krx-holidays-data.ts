/**
 * 2022~2027 공식 KRX 평일 휴장일(MMDD) 무의존성 단일 원천(SSOT) 데이터 모듈.
 *
 * - 외부 npm 패키지, 상위 폴더, Node 내장 모듈 import가 0건인 순수 TS 상수·타입·조회 모듈이다.
 * - `shared/krx-calendar.ts`와 `shared/quant/corporate-actions.ts`가 동일한 스냅샷을 공유해
 *   연도별 휴장일 불일치(2027년 누락 등)를 원천 차단한다.
 * - 외부로 노출된 배열은 모두 `Object.freeze`로 동결되며, 내부 판정용 `Set`은 모듈 비공개로 유지하여
 *   외부 강제 캐스팅 변이가 거래일·휴장일 판정을 오염시키지 못하도록 격리한다.
 * - Node 24 네이티브 erasable TS 실행과 100% 호환된다.
 */

/** KRX 공식 휴장일 스냅샷 출처 URL. */
export const KRX_HOLIDAYS_SOURCE_URL =
  'https://global.krx.co.kr/contents/GLB/05/0501/0501110000/GLB0501110000.jsp';

/** 공식 KRX 평일 휴장일 스냅샷 최소 커버 연도. */
export const KRX_HOLIDAYS_MIN_YEAR = 2022;

/** 공식 KRX 평일 휴장일 스냅샷 최대 커버 연도. */
export const KRX_HOLIDAYS_MAX_YEAR = 2027;

/** 공식 KRX 평일 휴장일 스냅샷 커버 연도 목록(2022~2027). */
export const KRX_HOLIDAYS_COVERED_YEARS = [2022, 2023, 2024, 2025, 2026, 2027] as const;

/** 공식 KRX 평일 휴장일 스냅샷 커버 연도 리터럴 유니온 타입. */
export type KrxHolidayCoveredYear = (typeof KRX_HOLIDAYS_COVERED_YEARS)[number];

/** 다년 KRX 평일 휴장일 스냅샷 버전 식별자. */
export const KRX_HOLIDAYS_CALENDAR_VERSION = 'krx-historical-holidays-2022-2027-v1';

/** 다년 KRX 평일 휴장일 스냅샷 정규화 문자열의 결정론 SHA-256 해시. */
export const KRX_HOLIDAYS_CALENDAR_SHA256 =
  '0dd01e743417947a984465f16f25d1c77200021c7189c12a50fbba0ddc8f8216';

/**
 * 2022~2027 연도별 공식 KRX 평일 휴장일(`MMDD`) 동결 원천 테이블.
 * - 2022(14일, 246거래일): 설연휴, 3·1절, 20대 대선(0309), 어린이날, 8회 지선(0601), 현충일, 광복절, 추석연휴, 개천절, 한글날 대체공휴일(1010), 연말휴장일(1230)
 * - 2023(15일, 245거래일): 설연휴, 3·1절, 근로자의날, 어린이날, 부처님오신날 대체공휴일(0529), 현충일, 광복절, 추석연휴, 임시공휴일(1002), 개천절, 한글날, 성탄절, 연말휴장일(1229)
 * - 2024(18일, 244거래일): 신정, 설연휴, 3·1절, 22대 총선(0410), 근로자의날, 어린이날 대체공휴일(0506), 부처님오신날(0515), 현충일, 광복절, 추석연휴, 국군의날 임시공휴일(1001), 개천절, 한글날, 성탄절, 연말휴장일(1231)
 * - 2025(19일, 242거래일): 신정, 임시공휴일(0127), 설연휴, 3·1절 대체공휴일(0303), 근로자의날, 어린이날, 부처님오신날 대체공휴일(0506), 21대 대선(0603), 현충일, 광복절, 개천절, 추석연휴·대체공휴일(1006~1008), 한글날, 성탄절, 연말휴장일(1231)
 * - 2026(17일, 244거래일): 신정, 설연휴(0216~0218), 3·1절 대체공휴일(0302), 근로자의날, 어린이날, 부처님오신날 대체공휴일(0525), 9회 지선(0603), 제헌절(0717), 광복절 대체공휴일(0817), 추석연휴(0924~0925), 개천절 대체공휴일(1005), 한글날, 성탄절, 연말휴장일(1231)
 * - 2027(16일, 245거래일): 우주항공청 공고 제2026-0078호 「2027년 월력요항」 및 한국거래소 증권시장 휴장 규정 전수 대조 확정 — 평일 공휴일·대체공휴일 15일(신정 0101, 설연휴·대체공휴일 0208~0209, 3·1절 0301, 노동절 대체공휴일 0503, 어린이날 0505, 부처님오신날 0513, 제헌절 대체공휴일 0719, 광복절 대체공휴일 0816, 추석연휴 0914~0916, 개천절 대체공휴일 1004, 한글날 대체공휴일 1011, 성탄절 대체공휴일 1227) + KRX 연말휴장일(1231; 개장일 2027-01-04, 폐장일 2027-12-30)
 */
export const KRX_HOLIDAY_MMDD_BY_YEAR: Readonly<Record<KrxHolidayCoveredYear, readonly string[]>> =
  Object.freeze({
    2022: Object.freeze([
      '0131',
      '0201',
      '0202',
      '0301',
      '0309',
      '0505',
      '0601',
      '0606',
      '0815',
      '0909',
      '0912',
      '1003',
      '1010',
      '1230',
    ]),
    2023: Object.freeze([
      '0123',
      '0124',
      '0301',
      '0501',
      '0505',
      '0529',
      '0606',
      '0815',
      '0928',
      '0929',
      '1002',
      '1003',
      '1009',
      '1225',
      '1229',
    ]),
    2024: Object.freeze([
      '0101',
      '0209',
      '0212',
      '0301',
      '0410',
      '0501',
      '0506',
      '0515',
      '0606',
      '0815',
      '0916',
      '0917',
      '0918',
      '1001',
      '1003',
      '1009',
      '1225',
      '1231',
    ]),
    2025: Object.freeze([
      '0101',
      '0127',
      '0128',
      '0129',
      '0130',
      '0303',
      '0501',
      '0505',
      '0506',
      '0603',
      '0606',
      '0815',
      '1003',
      '1006',
      '1007',
      '1008',
      '1009',
      '1225',
      '1231',
    ]),
    2026: Object.freeze([
      '0101',
      '0216',
      '0217',
      '0218',
      '0302',
      '0501',
      '0505',
      '0525',
      '0603',
      '0717',
      '0817',
      '0924',
      '0925',
      '1005',
      '1009',
      '1225',
      '1231',
    ]),
    2027: Object.freeze([
      '0101',
      '0208',
      '0209',
      '0301',
      '0503',
      '0505',
      '0513',
      '0719',
      '0816',
      '0914',
      '0915',
      '0916',
      '1004',
      '1011',
      '1227',
      '1231',
    ]),
  });

/** 외부 변이로부터 완전히 격리된 모듈 비공개 연도별 KRX 평일 휴장일 Set 조회 저장소. */
const INTERNAL_KRX_HOLIDAY_SETS: Readonly<Record<number, ReadonlySet<string>>> = Object.freeze({
  2022: new Set(KRX_HOLIDAY_MMDD_BY_YEAR[2022]),
  2023: new Set(KRX_HOLIDAY_MMDD_BY_YEAR[2023]),
  2024: new Set(KRX_HOLIDAY_MMDD_BY_YEAR[2024]),
  2025: new Set(KRX_HOLIDAY_MMDD_BY_YEAR[2025]),
  2026: new Set(KRX_HOLIDAY_MMDD_BY_YEAR[2026]),
  2027: new Set(KRX_HOLIDAY_MMDD_BY_YEAR[2027]),
});

/**
 * 지정 연도가 공식 KRX 평일 휴장일 스냅샷 커버 범위(`2022~2027`)에 포함되는지 판정한다.
 * @param year 검사할 4자리 정수 연도
 */
export function isKrxHolidayCoveredYear(year: number): year is KrxHolidayCoveredYear {
  return Number.isInteger(year) && year >= KRX_HOLIDAYS_MIN_YEAR && year <= KRX_HOLIDAYS_MAX_YEAR;
}

/**
 * 지정 연도(`YYYY`)와 월일(`MMDD`)이 공식 KRX 평일 휴장일 스냅샷에 등록되어 있는지 조회한다.
 * - 모듈 비공개 `INTERNAL_KRX_HOLIDAY_SETS`만 참조하므로 외부 복제본 변이의 영향을 받지 않는다.
 * @param year 4자리 정수 연도
 * @param mmdd 4자리 월일 문자열(`MMDD`)
 */
export function hasKrxWeekdayHoliday(year: number, mmdd: string): boolean {
  const holidays = INTERNAL_KRX_HOLIDAY_SETS[year];
  return Boolean(holidays && holidays.has(mmdd));
}

/**
 * 지정 연도의 공식 KRX 평일 휴장일(`MMDD`) 방어적 복제 `Set`을 반환한다.
 * @param year 4자리 정수 연도
 */
export function createKrxHolidaySetForYear(year: number): Set<string> {
  const holidays = INTERNAL_KRX_HOLIDAY_SETS[year];
  return holidays ? new Set(holidays) : new Set();
}

/**
 * 2022~2027 연도별 공식 KRX 평일 휴장일(`MMDD`) 방어적 복제 `Record<number, ReadonlySet<string>>`를 생성한다.
 */
export function createKrxHolidaysByYearMap(): Readonly<Record<number, ReadonlySet<string>>> {
  return Object.freeze({
    2022: createKrxHolidaySetForYear(2022),
    2023: createKrxHolidaySetForYear(2023),
    2024: createKrxHolidaySetForYear(2024),
    2025: createKrxHolidaySetForYear(2025),
    2026: createKrxHolidaySetForYear(2026),
    2027: createKrxHolidaySetForYear(2027),
  });
}
