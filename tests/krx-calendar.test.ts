/**
 * 2022~2027 공식 KRX 연도별 휴장일 스냅샷, 2026→2027 연도 경계 및 2028 Fail-Closed 단위 테스트.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  CALENDAR_VERIFIED_THROUGH,
  CALENDAR_WARNING_DAYS,
  KRX_HISTORICAL_CALENDAR_SHA256,
  KRX_HISTORICAL_CALENDAR_VERSION,
  KRX_HISTORICAL_COVERED_YEARS,
  KRX_HISTORICAL_HOLIDAYS_BY_YEAR,
  KRX_HISTORICAL_MAX_YEAR,
  KRX_HISTORICAL_MIN_YEAR,
  KRX_OPERATIONAL_YEARS,
  calendarSource,
  checkCalendarFreshness,
  getKrxHolidaysForYear,
  historicalCalendarSource,
  isCalendarSnapshotFresh,
  isHistoricalCalendarYearCovered,
  isKrxHistoricalTradingDay,
  isKrxTradingDay,
  krxHistoricalTradingDates,
  krxSessionNotice,
  krxTradingDates,
  needsSessionNotice,
  verifyCalendar,
  verifyHistoricalCalendar,
} from '../shared/krx-calendar.ts';
import { krxHours } from '../shared/trading-policy.ts';

test('2022~2027 연도별 거래일 수(246/245/244/242/244/245), 주말 휴장 오기 0건 및 결정론 SHA-256 정합성을 만족한다', () => {
  assert.equal(KRX_HISTORICAL_MIN_YEAR, 2022);
  assert.equal(KRX_HISTORICAL_MAX_YEAR, 2027);
  assert.deepEqual([...KRX_HISTORICAL_COVERED_YEARS], [2022, 2023, 2024, 2025, 2026, 2027]);
  assert.deepEqual([...KRX_OPERATIONAL_YEARS], [2026, 2027]);
  assert.equal(historicalCalendarSource, calendarSource);
  assert.equal(KRX_HISTORICAL_CALENDAR_VERSION, 'krx-historical-holidays-2022-2027-v1');

  const expectedCounts: Record<number, { holidays: number; tradingDays: number }> = {
    2022: { holidays: 14, tradingDays: 246 },
    2023: { holidays: 15, tradingDays: 245 },
    2024: { holidays: 18, tradingDays: 244 },
    2025: { holidays: 19, tradingDays: 242 },
    2026: { holidays: 17, tradingDays: 244 },
    2027: { holidays: 16, tradingDays: 245 },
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

  // 2026·2027 운영 거래일 목록은 krxHistoricalTradingDates와 100% 일치
  assert.deepEqual(
    krxHistoricalTradingDates('20260101', '20261231'),
    krxTradingDates('20260101', '20261231'),
  );
  const trading2027 = krxTradingDates('20270101', '20271231');
  assert.equal(trading2027.length, 245);
  assert.equal(trading2027[0], '20270104');
  assert.equal(trading2027.at(-1), '20271230');
  assert.deepEqual(krxHistoricalTradingDates('20270101', '20271231'), trading2027);

  // 결정론 SHA-256 검증
  const canonical = KRX_HISTORICAL_COVERED_YEARS.map(
    (y) => `${y}:${[...KRX_HISTORICAL_HOLIDAYS_BY_YEAR[y]!].join(',')}`,
  ).join('\n');
  const computedSha = createHash('sha256').update(canonical).digest('hex');
  assert.equal(KRX_HISTORICAL_CALENDAR_SHA256, computedSha);
});

test('2027년 공식 평일 휴장일 16일 전수 차단, 2026 휴장일 비오염, 평일 정상 개장일 및 수능일 비하드코딩을 검증한다', () => {
  const official2027Holidays = [
    '20270101', // 신정
    '20270208', // 설날 연휴
    '20270209', // 설날 대체공휴일
    '20270301', // 삼일절
    '20270503', // 노동절 대체공휴일
    '20270505', // 어린이날
    '20270513', // 부처님오신날
    '20270719', // 제헌절 대체공휴일
    '20270816', // 광복절 대체공휴일
    '20270914', // 추석 연휴
    '20270915', // 추석
    '20270916', // 추석 연휴
    '20271004', // 개천절 대체공휴일
    '20271011', // 한글날 대체공휴일
    '20271227', // 기독탄신일 대체공휴일
    '20271231', // KRX 연말 휴장일
  ];
  assert.equal(official2027Holidays.length, 16);

  for (const ymd of official2027Holidays) {
    const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    assert.equal(isKrxTradingDay(ymd), false, `${ymd}는 2027년 휴장일이어야 합니다.`);
    assert.equal(isKrxTradingDay(iso), false, `${iso}는 2027년 휴장일이어야 합니다.`);
    assert.equal(isKrxHistoricalTradingDay(ymd), false, `${ymd}는 다년 휴장일이어야 합니다.`);
    assert.equal(isKrxHistoricalTradingDay(iso), false, `${iso}는 다년 휴장일이어야 합니다.`);
  }

  // 2027년 평일 정상 개장일 및 2026년 전용 휴장일(0216·0217·0218·0525·0603·0924) 비오염 확인
  const open2027Days = [
    '20270104', // 첫 거래일
    '20270216', // 2026년 설 연휴였으나 2027년은 화요일 정상 영업일
    '20270217', // 2026년 설날이었으나 2027년은 수요일 정상 영업일
    '20270218', // 2026년 설 연휴였으나 2027년은 목요일 정상 영업일
    '20270510', // 평일 정상 영업일
    '20270525', // 2026년 부처님오신날 대체공휴일이었으나 2027년은 화요일 정상 영업일
    '20270603', // 2026년 지방선거일이었으나 2027년은 목요일 정상 영업일
    '20270924', // 2026년 추석 연휴였으나 2027년은 금요일 정상 영업일
    '20271118', // 수능 미확정: 평일 정상 거래일로 유지(하드코딩 금지)
    '20271230', // 마지막 거래일
  ];
  for (const ymd of open2027Days) {
    const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    assert.equal(isKrxTradingDay(ymd), true, `${ymd}는 2027년 정상 거래일이어야 합니다.`);
    assert.equal(isKrxTradingDay(iso), true, `${iso}는 2027년 정상 거래일이어야 합니다.`);
    assert.equal(isKrxHistoricalTradingDay(ymd), true);
  }

  // 수능일(2027-11-18) 비하드코딩 원칙 검증
  assert.equal(needsSessionNotice('2027-11-18'), false);
  assert.equal(krxSessionNotice('2027-11-18'), undefined);
  assert.deepEqual(krxHours('2027-11-18'), { open: '09:00', close: '15:30' });
});

test('2026→2027 연도 경계 verifyCalendar 거래일·특별장(2027-01-04 10:00~15:30) 공지 필수 조건을 검증한다', () => {
  // 특별장 세션 확인 (2026 보존 + 2027-01-04 추가)
  assert.equal(needsSessionNotice('2026-01-02'), true);
  assert.equal(needsSessionNotice('2026-11-19'), true);
  assert.equal(needsSessionNotice('2027-01-04'), true);
  assert.equal(needsSessionNotice('20270104'), true);
  assert.deepEqual(krxHours('20260102'), { open: '10:00', close: '15:30' });
  assert.deepEqual(krxHours('20261119'), { open: '10:00', close: '16:30' });
  assert.deepEqual(krxHours('20270104'), { open: '10:00', close: '15:30' });
  assert.deepEqual(krxHours('2027-01-04'), { open: '10:00', close: '15:30' });

  const expectedBoundaryDates = ['20261228', '20261229', '20261230', '20270104', '20270105'];
  assert.deepEqual(krxTradingDates('20261228', '20270105'), expectedBoundaryDates);

  const boundaryBars = expectedBoundaryDates.map((date) => ({ date, volume: 1_000 }));
  const verifiedBoundary = verifyCalendar('20261228', '20270105', boundaryBars);
  assert.equal(verifiedBoundary.verified, true);
  assert.deepEqual(verifiedBoundary.dates, expectedBoundaryDates);
  assert.deepEqual(verifiedBoundary.mismatch, []);

  // 2027-01-04 특별 개장 공지가 누락되면 Fail-Closed(verified: false)
  const missingJan4Notice = verifyCalendar('20261228', '20270105', boundaryBars, (day) =>
    day === '2027-01-04' ? undefined : krxSessionNotice(day),
  );
  assert.equal(missingJan4Notice.verified, false);
  assert.deepEqual(missingJan4Notice.dates, expectedBoundaryDates);
  assert.deepEqual(missingJan4Notice.mismatch, []);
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
  assert.equal(isKrxHistoricalTradingDay('20270229'), false);
  assert.equal(isKrxHistoricalTradingDay('20211230'), false);
  assert.equal(isKrxHistoricalTradingDay('20280103'), false);
  assert.equal(isHistoricalCalendarYearCovered(2021), false);
  assert.equal(isHistoricalCalendarYearCovered(2022), true);
  assert.equal(isHistoricalCalendarYearCovered(2026), true);
  assert.equal(isHistoricalCalendarYearCovered(2027), true);
  assert.equal(isHistoricalCalendarYearCovered(2028), false);
  assert.equal(isHistoricalCalendarYearCovered(2024.5), false);
});

test('krxHistoricalTradingDates 및 verifyHistoricalCalendar 양방향 불일치·미커버 연도를 Fail-Closed로 거부한다', () => {
  // 미커버 연도(2021, 2028) 포함 시 빈 배열 반환
  assert.deepEqual(krxHistoricalTradingDates('20211228', '20220107'), []);
  assert.deepEqual(krxHistoricalTradingDates('20271228', '20280105'), []);
  assert.deepEqual(krxHistoricalTradingDates('20240510', '20240501'), []);
  assert.deepEqual(krxHistoricalTradingDates('20240230', '20240305'), []);

  // 정상 다년 구간(2022~2027) 통과 검증
  const multiYearDates = krxHistoricalTradingDates('20221228', '20270108');
  assert.ok(multiYearDates.length > 970);
  const fullBars = multiYearDates.map((date) => ({ date, volume: 1_000 }));
  const ok = verifyHistoricalCalendar('20221228', '20270108', fullBars);
  assert.equal(ok.verified, true);
  assert.deepEqual(ok.mismatch, []);
  assert.equal(ok.dates.length, multiYearDates.length);
  assert.equal(ok.source, calendarSource);
  assert.deepEqual(ok.coveredYears, [2022, 2023, 2024, 2025, 2026, 2027]);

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

  const uncovered2028 = verifyHistoricalCalendar('20271229', '20280105', [
    { date: '20271229', volume: 10 },
    { date: '20271230', volume: 10 },
    { date: '20280103', volume: 10 },
  ]);
  assert.equal(uncovered2028.verified, false);
});

test('2026~2027 운영 신선도, 만료 임박 경고(30일), 2028 전 경로 Fail-Closed 및 공개 Set 변이 격리를 검증한다', () => {
  assert.equal(CALENDAR_VERIFIED_THROUGH, '2027-12-31');
  assert.equal(CALENDAR_WARNING_DAYS, 30);

  // 운영 연도 범위(2026, 2027만 true; 2025 이하 및 2028 이상은 false)
  assert.equal(isCalendarSnapshotFresh(2026), true);
  assert.equal(isCalendarSnapshotFresh(2027), true);
  assert.equal(isCalendarSnapshotFresh('2026-12-04'), true);
  assert.equal(isCalendarSnapshotFresh('20270104'), true);
  assert.equal(isCalendarSnapshotFresh(2025), false);
  assert.equal(isCalendarSnapshotFresh(2024), false);
  assert.equal(isCalendarSnapshotFresh(2022), false);
  assert.equal(isCalendarSnapshotFresh(2028), false);
  assert.equal(isCalendarSnapshotFresh('20280103'), false);
  assert.equal(isCalendarSnapshotFresh('2027-02-29'), false);

  // 고정 기준일별 checkCalendarFreshness 판정 (실제 시스템 시계 비의존)
  const stale2025 = checkCalendarFreshness('2025-06-04');
  assert.equal(stale2025.fresh, false);
  assert.equal(stale2025.daysRemaining, -1);

  const fresh2026Dec04 = checkCalendarFreshness('2026-12-04');
  assert.equal(fresh2026Dec04.fresh, true);
  assert.equal(fresh2026Dec04.daysRemaining, 392);
  assert.equal(fresh2026Dec04.warning, null);

  const fresh2027Nov30 = checkCalendarFreshness('2027-11-30');
  assert.equal(fresh2027Nov30.fresh, true);
  assert.equal(fresh2027Nov30.daysRemaining, 31);
  assert.equal(fresh2027Nov30.warning, null);

  const warn2027Dec01 = checkCalendarFreshness('2027-12-01');
  assert.equal(warn2027Dec01.fresh, true);
  assert.equal(warn2027Dec01.daysRemaining, 30);
  assert.ok(warn2027Dec01.warning?.includes('2027-12-31'));
  assert.ok(warn2027Dec01.warning?.includes('30일'));

  const warn2027Dec31 = checkCalendarFreshness('2027-12-31');
  assert.equal(warn2027Dec31.fresh, true);
  assert.equal(warn2027Dec31.daysRemaining, 0);
  assert.ok(warn2027Dec31.warning?.includes('2027-12-31'));
  assert.ok(warn2027Dec31.warning?.includes('0일'));

  const stale2028Jan01 = checkCalendarFreshness('2028-01-01');
  assert.equal(stale2028Jan01.fresh, false);
  assert.equal(stale2028Jan01.daysRemaining, -1);

  const stale2028Jan03 = checkCalendarFreshness('2028-01-03');
  assert.equal(stale2028Jan03.fresh, false);
  assert.equal(stale2028Jan03.daysRemaining, -1);
  assert.ok(stale2028Jan03.warning?.includes('2028년'));

  // 2025 및 2028 전 경로 Fail-Closed 검증
  assert.equal(isKrxTradingDay('20250604'), false);
  assert.equal(isKrxTradingDay('20260604'), true);
  assert.equal(isKrxTradingDay('20280103'), false);
  assert.equal(isKrxTradingDay('2028-01-03'), false);
  assert.deepEqual(krxTradingDates('20280101', '20280110'), []);
  assert.equal(
    verifyCalendar('20271229', '20280104', [
      { date: '20271229', volume: 10 },
      { date: '20271230', volume: 10 },
    ]).verified,
    false,
  );

  // 2022~2027 공개 export Set 및 getKrxHolidaysForYear 반환 Set 변이(delete/add)가 내부 휴장일 판정에 0건 영향임을 검증
  const representativeByYear: ReadonlyArray<{ year: number; mmdd: string; ymd: string }> = [
    { year: 2022, mmdd: '0309', ymd: '20220309' },
    { year: 2023, mmdd: '1002', ymd: '20231002' },
    { year: 2024, mmdd: '0410', ymd: '20240410' },
    { year: 2025, mmdd: '0603', ymd: '20250603' },
    { year: 2026, mmdd: '0603', ymd: '20260603' },
    { year: 2027, mmdd: '0719', ymd: '20270719' },
  ];
  const mutable2026 = KRX_HISTORICAL_HOLIDAYS_BY_YEAR[2026] as Set<string>;
  const mutable2027 = KRX_HISTORICAL_HOLIDAYS_BY_YEAR[2027] as Set<string>;
  const cloned2027 = getKrxHolidaysForYear(2027) as Set<string>;
  mutable2026.add('0604');
  mutable2027.add('0510');
  cloned2027.delete('0301');
  cloned2027.add('0511');
  for (const item of representativeByYear) {
    (KRX_HISTORICAL_HOLIDAYS_BY_YEAR[item.year] as Set<string>).delete(item.mmdd);
  }
  try {
    assert.equal(
      isKrxTradingDay('20260604'),
      true,
      '외부 2026 Set 변이가 내부 거래일 판정을 오염시켜서는 안 됩니다.',
    );
    assert.equal(
      isKrxTradingDay('20270510'),
      true,
      '외부 2027 Set(.add) 변이가 내부 isKrxTradingDay 판정을 오염시켜서는 안 됩니다.',
    );
    assert.equal(
      isKrxTradingDay('20270719'),
      false,
      '외부 2027 Set(.delete) 변이가 내부 isKrxTradingDay 휴장일 판정을 오염시켜서는 안 됩니다.',
    );
    assert.equal(
      isKrxTradingDay('20270301'),
      false,
      'getKrxHolidaysForYear(2027) 반환본 변이가 내부 판정을 오염시켜서는 안 됩니다.',
    );
    assert.equal(isKrxHistoricalTradingDay('20260604'), true);
    assert.equal(isKrxHistoricalTradingDay('20270510'), true);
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
    mutable2027.delete('0510');
    for (const item of representativeByYear) {
      (KRX_HISTORICAL_HOLIDAYS_BY_YEAR[item.year] as Set<string>).add(item.mmdd);
    }
  }
});
