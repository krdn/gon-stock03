/**
 * 2022~2026 공식 KRX 연도별 휴장일 스냅샷 및 다년 양방향 캘린더 검증 단위 테스트.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  CALENDAR_VERIFIED_THROUGH,
  KRX_HISTORICAL_CALENDAR_SHA256,
  KRX_HISTORICAL_CALENDAR_VERSION,
  KRX_HISTORICAL_COVERED_YEARS,
  KRX_HISTORICAL_HOLIDAYS_BY_YEAR,
  KRX_HISTORICAL_MAX_YEAR,
  KRX_HISTORICAL_MIN_YEAR,
  calendarSource,
  checkCalendarFreshness,
  getKrxHolidaysForYear,
  historicalCalendarSource,
  isCalendarSnapshotFresh,
  isHistoricalCalendarYearCovered,
  isKrxHistoricalTradingDay,
  isKrxTradingDay,
  krxHistoricalTradingDates,
  krxTradingDates,
  verifyHistoricalCalendar,
} from '../shared/krx-calendar.ts';

test('2022~2026 연도별 거래일 수(246/245/244/242/244), 주말 휴장 오기 0건 및 결정론 SHA-256 정합성을 만족한다', () => {
  assert.equal(KRX_HISTORICAL_MIN_YEAR, 2022);
  assert.equal(KRX_HISTORICAL_MAX_YEAR, 2026);
  assert.deepEqual([...KRX_HISTORICAL_COVERED_YEARS], [2022, 2023, 2024, 2025, 2026]);
  assert.equal(historicalCalendarSource, calendarSource);
  assert.match(KRX_HISTORICAL_CALENDAR_VERSION, /^krx-historical-holidays-2022-2026/);

  const expectedCounts: Record<number, { holidays: number; tradingDays: number }> = {
    2022: { holidays: 14, tradingDays: 246 },
    2023: { holidays: 15, tradingDays: 245 },
    2024: { holidays: 18, tradingDays: 244 },
    2025: { holidays: 19, tradingDays: 242 },
    2026: { holidays: 17, tradingDays: 244 },
  };

  for (const year of KRX_HISTORICAL_COVERED_YEARS) {
    const holidaySet = KRX_HISTORICAL_HOLIDAYS_BY_YEAR[year];
    assert.ok(holidaySet, `${year}년 휴장일 스냅샷이 존재해야 합니다.`);
    assert.equal(holidaySet.size, expectedCounts[year]!.holidays, `${year}년 평일 휴장일 수 불일치`);

    // 주말 휴장 오기 0건 확인
    for (const mmdd of holidaySet) {
      assert.match(mmdd, /^\d{4}$/);
      const utc = new Date(`${year}-${mmdd.slice(0, 2)}-${mmdd.slice(2, 4)}T00:00:00Z`);
      const dow = utc.getUTCDay();
      assert.ok(
        dow >= 1 && dow <= 5,
        `${year}-${mmdd} 휴장일이 주말(dow=${dow})로 오기되었습니다.`,
      );
    }

    const dates = krxHistoricalTradingDates(`${year}0101`, `${year}1231`);
    assert.equal(
      dates.length,
      expectedCounts[year]!.tradingDays,
      `${year}년 거래일 수 불일치`,
    );
  }

  // 2026 거래일 목록은 기존 krxTradingDates와 100% 일치
  assert.deepEqual(
    krxHistoricalTradingDates('20260101', '20261231'),
    krxTradingDates('20260101', '20261231'),
  );

  // 결정론 SHA-256 검증
  const canonical = KRX_HISTORICAL_COVERED_YEARS.map(
    (y) => `${y}:${[...KRX_HISTORICAL_HOLIDAYS_BY_YEAR[y]!].join(',')}`,
  ).join('\n');
  const computedSha = createHash('sha256').update(canonical).digest('hex');
  assert.equal(KRX_HISTORICAL_CALENDAR_SHA256, computedSha);
});

test('2022~2025 주요 임시공휴일·선거일 휴장 및 인접 거래일 판정이 정확하다', () => {
  const specialHolidays = [
    '2022-03-09', // 제20대 대통령선거
    '2022-06-01', // 제8회 전국동시지방선거
    '2023-05-29', // 부처님오신날 대체공휴일
    '2023-10-02', // 임시공휴일
    '2024-04-10', // 제22대 국회의원선거
    '2024-10-01', // 국군의날 임시공휴일
    '2025-01-27', // 설 연휴 임시공휴일
    '2025-06-03', // 제21대 대통령선거
  ];

  for (const iso of specialHolidays) {
    const ymd = iso.replaceAll('-', '');
    assert.equal(isKrxHistoricalTradingDay(iso), false, `${iso}는 휴장일이어야 합니다.`);
    assert.equal(isKrxHistoricalTradingDay(ymd), false, `${ymd}는 휴장일이어야 합니다.`);
  }

  // 인접 정상 영업일 대조 확인
  for (const openDay of ['20220310', '20220602', '20230530', '20240411', '20241002', '20250604']) {
    assert.equal(isKrxHistoricalTradingDay(openDay), true, `${openDay}는 거래일이어야 합니다.`);
  }

  // 비정상 날짜·미커버 연도 차단
  assert.equal(isKrxHistoricalTradingDay('20240230'), false);
  assert.equal(isKrxHistoricalTradingDay('20211230'), false);
  assert.equal(isKrxHistoricalTradingDay('20270104'), false);
  assert.equal(isHistoricalCalendarYearCovered(2021), false);
  assert.equal(isHistoricalCalendarYearCovered(2022), true);
  assert.equal(isHistoricalCalendarYearCovered(2026), true);
  assert.equal(isHistoricalCalendarYearCovered(2027), false);
  assert.equal(isHistoricalCalendarYearCovered(2024.5), false);
});

test('krxHistoricalTradingDates 및 verifyHistoricalCalendar 양방향 불일치·미커버 연도를 Fail-Closed로 거부한다', () => {
  // 미커버 연도 포함 시 빈 배열 반환
  assert.deepEqual(krxHistoricalTradingDates('20211228', '20220107'), []);
  assert.deepEqual(krxHistoricalTradingDates('20261228', '20270105'), []);
  assert.deepEqual(krxHistoricalTradingDates('20240510', '20240501'), []);
  assert.deepEqual(krxHistoricalTradingDates('20240230', '20240305'), []);

  // 정상 다년 구간(2022~2026) 통과 검증
  const multiYearDates = krxHistoricalTradingDates('20221228', '20260109');
  assert.ok(multiYearDates.length > 730);
  const fullBars = multiYearDates.map((date) => ({ date, volume: 1_000 }));
  const ok = verifyHistoricalCalendar('20221228', '20260109', fullBars);
  assert.equal(ok.verified, true);
  assert.deepEqual(ok.mismatch, []);
  assert.equal(ok.dates.length, multiYearDates.length);
  assert.equal(ok.source, calendarSource);
  assert.deepEqual(ok.coveredYears, [2022, 2023, 2024, 2025, 2026]);

  // 누락(거래량 0) 거부
  const missingOne = verifyHistoricalCalendar(
    '20240408',
    '20240412',
    krxHistoricalTradingDates('20240408', '20240412').map((date) => ({
      date,
      volume: date === '20240411' ? 0 : 10,
    })),
  );
  assert.equal(missingOne.verified, false);
  assert.deepEqual(missingOne.mismatch, ['20240411']);

  // 초과(선거일 휴장일 20240410에 봉 존재) 거부
  const unexpectedHolidayBar = verifyHistoricalCalendar('20240408', '20240412', [
    ...krxHistoricalTradingDates('20240408', '20240412').map((date) => ({ date, volume: 10 })),
    { date: '20240410', volume: 50 },
  ]);
  assert.equal(unexpectedHolidayBar.verified, false);
  assert.deepEqual(unexpectedHolidayBar.mismatch, ['20240410']);

  // 미커버 연도 포함 시 verified: false
  const uncovered = verifyHistoricalCalendar('20211229', '20220105', [
    { date: '20211229', volume: 10 },
    { date: '20220103', volume: 10 },
  ]);
  assert.equal(uncovered.verified, false);
});

test('기존 2026 전용 isCalendarSnapshotFresh / isKrxTradingDay / checkCalendarFreshness 하위 호환성이 100% 보존된다', () => {
  assert.equal(CALENDAR_VERIFIED_THROUGH, '2026-12-31');
  assert.equal(isCalendarSnapshotFresh(2026), true);
  assert.equal(isCalendarSnapshotFresh(2025), false);
  assert.equal(isCalendarSnapshotFresh(2024), false);
  assert.equal(isCalendarSnapshotFresh(2022), false);
  assert.equal(isCalendarSnapshotFresh(2027), false);

  assert.equal(isKrxTradingDay('20250604'), false);
  assert.equal(isKrxTradingDay('20260604'), true);

  assert.equal(checkCalendarFreshness('20250604').fresh, false);
  assert.equal(checkCalendarFreshness('20260604').fresh, true);
  assert.equal(checkCalendarFreshness('20270104').fresh, false);

  // [R3 Astra Major 3 + Carbon Minor 2] 2022~2026 공개 export Set 변이(delete/add)가 내부 휴장일 판정에 0건 영향임을 검증
  const representativeByYear: ReadonlyArray<{ year: number; mmdd: string; ymd: string }> = [
    { year: 2022, mmdd: '0309', ymd: '20220309' },
    { year: 2023, mmdd: '1002', ymd: '20231002' },
    { year: 2024, mmdd: '0410', ymd: '20240410' },
    { year: 2025, mmdd: '0603', ymd: '20250603' },
    { year: 2026, mmdd: '0603', ymd: '20260603' },
  ];
  const mutable2026 = KRX_HISTORICAL_HOLIDAYS_BY_YEAR[2026] as Set<string>;
  mutable2026.add('0604');
  for (const item of representativeByYear) {
    (KRX_HISTORICAL_HOLIDAYS_BY_YEAR[item.year] as Set<string>).delete(item.mmdd);
  }
  try {
    assert.equal(
      isKrxTradingDay('20260604'),
      true,
      '외부 2026 Set 변이가 기존 isKrxTradingDay 내부 holidays를 오염시켜서는 안 됩니다.',
    );
    assert.equal(
      isKrxHistoricalTradingDay('20260604'),
      true,
      '외부 2026 Set 변이가 내부 다년 달력 판정을 오염시켜서는 안 됩니다.',
    );
    for (const item of representativeByYear) {
      assert.equal(
        isKrxHistoricalTradingDay(item.ymd),
        false,
        `${item.year}년 공개 Set에서 ${item.mmdd}를 삭제해도 내부 판정은 여전히 휴장일(false)이어야 합니다.`,
      );
      assert.equal(
        getKrxHolidaysForYear(item.year).has(item.mmdd),
        true,
        `getKrxHolidaysForYear(${item.year})는 내부 비공개 저장소의 복제본을 반환해야 합니다.`,
      );
    }
  } finally {
    mutable2026.delete('0604');
    for (const item of representativeByYear) {
      (KRX_HISTORICAL_HOLIDAYS_BY_YEAR[item.year] as Set<string>).add(item.mmdd);
    }
  }
});
