/**
 * 2022~2027 공식 KRX 연도별 휴장일 스냅샷, 2027 미발행 공지 특수일(2027-01-04 · 2027-11-18) Fail-Closed 및 2028 전환 단위 테스트.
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
  hasConfirmedKrxSession,
  hasValidSessionNotice,
  historicalCalendarSource,
  isCalendarSnapshotFresh,
  isHistoricalCalendarYearCovered,
  isKrxHistoricalTradingDay,
  isKrxTradingDay,
  isOfficialKrxNoticeUrl,
  isValidSessionNoticeForDay,
  krxHistoricalTradingDates,
  krxSessionNotice,
  krxTradingDates,
  needsSessionNotice,
  resolveConfirmedKrxHours,
  verifyCalendar,
  verifyHistoricalCalendar,
} from '../shared/krx-calendar.ts';
import { initialState } from '../shared/fixtures.ts';
import {
  afterCloseBuffer,
  defaultOncePolicy,
  exchangeNotice,
  krxHours,
  sessionBounds,
  type ExchangeNotice,
} from '../shared/trading-policy.ts';
import { evaluateOncePreflight } from '../src/pages/trading-settings-helpers.ts';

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

test('2027년 공식 평일 휴장일 16일 전수 차단, 2026 휴장일 비오염 및 평일 개장일 판정이 정확하다', () => {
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

  // 2027년 평일 개장일 및 2026년 전용 휴장일(0216·0217·0218·0525·0603·0924) 비오염 확인
  const open2027Days = [
    '20270104', // 첫 거래일(공지 필수 특수일)
    '20270216', // 2026년 설 연휴였으나 2027년은 화요일 정상 영업일
    '20270217', // 2026년 설날이었으나 2027년은 수요일 정상 영업일
    '20270218', // 2026년 설 연휴였으나 2027년은 목요일 정상 영업일
    '20270510', // 평일 정상 영업일
    '20270525', // 2026년 부처님오신날 대체공휴일이었으나 2027년은 화요일 정상 영업일
    '20270603', // 2026년 지방선거일이었으나 2027년은 목요일 정상 영업일
    '20270924', // 2026년 추석 연휴였으나 2027년은 금요일 정상 영업일
    '20271118', // 교육부 확정 2028학년도 수능일(거래일이나 공지 필수 특수일)
    '20271230', // 마지막 거래일
  ];
  for (const ymd of open2027Days) {
    const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    assert.equal(isKrxTradingDay(ymd), true, `${ymd}는 2027년 거래일이어야 합니다.`);
    assert.equal(isKrxTradingDay(iso), true, `${iso}는 2027년 거래일이어야 합니다.`);
    assert.equal(isKrxHistoricalTradingDay(ymd), true);
  }
});

test('2027-01-04(연초 개장일) 및 2027-11-18(교육부 확정 수능일)은 공지 미주입 시 Fail-Closed 차단되고 KRX 공지 주입 시 해당 시각으로 통과한다', () => {
  // 1) 기존 확정된 2026 특별장은 내장 sessions에 보존
  assert.equal(needsSessionNotice('2026-01-02'), true);
  assert.equal(needsSessionNotice('2026-11-19'), true);
  assert.ok(krxSessionNotice('2026-01-02'));
  assert.ok(krxSessionNotice('2026-11-19'));
  assert.deepEqual(krxHours('20260102'), { open: '10:00', close: '15:30' });
  assert.deepEqual(krxHours('20261119'), { open: '10:00', close: '16:30' });

  // 2) 2027-01-04 및 2027-11-18은 requiredNotices에 등록되지만 미발행 KRX 시간 공지는 기본 sessions에 넣지 않음
  assert.equal(needsSessionNotice('2027-01-04'), true);
  assert.equal(needsSessionNotice('20270104'), true);
  assert.equal(needsSessionNotice('2027-11-18'), true);
  assert.equal(needsSessionNotice('20271118'), true);
  assert.equal(krxSessionNotice('2027-01-04'), undefined);
  assert.equal(krxSessionNotice('20270104'), undefined);
  assert.equal(krxSessionNotice('2027-11-18'), undefined);
  assert.equal(krxSessionNotice('20271118'), undefined);
  assert.equal(hasConfirmedKrxSession('2027-01-04'), false);
  assert.equal(hasConfirmedKrxSession('2027-11-18'), false);
  assert.equal(resolveConfirmedKrxHours('2027-01-04'), null);
  assert.equal(resolveConfirmedKrxHours('2027-11-18'), null);
  assert.equal(sessionBounds('2027-01-04', { open: '09:00', close: '15:30' }), null);
  assert.equal(sessionBounds('2027-11-18', { open: '09:00', close: '15:30' }), null);
  assert.equal(sessionBounds('2027-11-18', { open: '15:45', close: '16:15' }), null);

  // 3) 연도 경계(20261228 ~ 20270105): 공지 미주입 시 5거래일 목록은 산출되나 verified === false (Fail-Closed)
  const expectedBoundaryDates = ['20261228', '20261229', '20261230', '20270104', '20270105'];
  assert.deepEqual(krxTradingDates('20261228', '20270105'), expectedBoundaryDates);

  const boundaryBars = expectedBoundaryDates.map((date) => ({ date, volume: 1_000 }));
  const unconfirmedBoundary = verifyCalendar('20261228', '20270105', boundaryBars);
  assert.equal(unconfirmedBoundary.verified, false);
  assert.deepEqual(unconfirmedBoundary.dates, expectedBoundaryDates);
  assert.deepEqual(unconfirmedBoundary.mismatch, []);

  // 2027-01-04 공지 미주입 시 15:40 및 18:00 장후 마감 완료 판정(afterCloseBuffer)도 Fail-Closed 차단
  assert.equal(afterCloseBuffer('20270104', Date.parse('2027-01-04T15:40:00+09:00')), false);
  assert.equal(afterCloseBuffer('2027-01-04', Date.parse('2027-01-04T18:00:00+09:00')), false);

  // 2027-01-04 KRX 공식 공지(10:00~15:30) 주입 시 verifyCalendar === true 및 15:40 장후 버퍼 통과
  const jan4Notice: ExchangeNotice = {
    date: '2027-01-04',
    open: '10:00',
    close: '15:30',
    source: 'https://kind.krx.co.kr/external/2026/12/20/2027-open.htm',
  };
  const verifiedBoundary = verifyCalendar('20261228', '20270105', boundaryBars, (day) =>
    day === '2027-01-04' ? jan4Notice : krxSessionNotice(day),
  );
  assert.equal(verifiedBoundary.verified, true);
  assert.deepEqual(verifiedBoundary.dates, expectedBoundaryDates);
  assert.deepEqual(verifiedBoundary.mismatch, []);
  assert.deepEqual(krxHours('2027-01-04', jan4Notice), { open: '10:00', close: '15:30' });
  assert.equal(
    afterCloseBuffer('20270104', Date.parse('2027-01-04T15:39:59+09:00'), jan4Notice),
    false,
  );
  assert.equal(
    afterCloseBuffer('20270104', Date.parse('2027-01-04T15:40:00+09:00'), jan4Notice),
    true,
  );

  // 4) 2027-11-18(2028학년도 수능일): 공지 미주입 시 verifyCalendar === false 및 15:40 장후 완료 거짓 통과 차단
  const csatBars = [{ date: '20271118', volume: 1_000 }];
  assert.equal(verifyCalendar('20271118', '20271118', csatBars).verified, false);
  assert.equal(afterCloseBuffer('20271118', Date.parse('2027-11-18T15:40:00+09:00')), false);
  assert.equal(afterCloseBuffer('2027-11-18', Date.parse('2027-11-18T18:00:00+09:00')), false);

  // 2027-11-18 KRX 공식 공지(10:00~16:30) 주입 시 verifyCalendar === true 및 16:40(16:30+10분) 기준 판정
  const csatNotice: ExchangeNotice = {
    date: '2027-11-18',
    open: '10:00',
    close: '16:30',
    source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
  };
  const verifiedCsat = verifyCalendar('20271118', '20271118', csatBars, (day) =>
    day === '2027-11-18' ? csatNotice : krxSessionNotice(day),
  );
  assert.equal(verifiedCsat.verified, true);
  assert.equal(hasConfirmedKrxSession('2027-11-18', csatNotice), true);
  assert.deepEqual(resolveConfirmedKrxHours('2027-11-18', csatNotice), {
    open: '10:00',
    close: '16:30',
  });
  assert.ok(sessionBounds('2027-11-18', { open: '15:45', close: '16:15' }, csatNotice));
  assert.deepEqual(krxHours('2027-11-18', csatNotice), { open: '10:00', close: '16:30' });
  assert.equal(
    afterCloseBuffer('20271118', Date.parse('2027-11-18T15:40:00+09:00'), csatNotice),
    false,
    '수능일 10:00~16:30 공지 주입 시 15:40 장후 완료는 반드시 거부되어야 합니다.',
  );
  assert.equal(
    afterCloseBuffer('20271118', Date.parse('2027-11-18T16:39:59+09:00'), csatNotice),
    false,
  );
  assert.equal(
    afterCloseBuffer('20271118', Date.parse('2027-11-18T16:40:00+09:00'), csatNotice),
    true,
  );

  // 5) [R3 Astra Minor 1] 매매설정 Pre-flight에서 미공지 2027-11-18 + 15:45~16:15 입력 시
  //    평시 09:00~15:30 공식 정규장 단정 없이 공지 미확인(Fail-Closed) 판정이 선행됨을 검증
  const basePolicy = defaultOncePolicy('2027-11-18');
  const unconfirmedPreflight = evaluateOncePreflight(
    {
      kind: 'once',
      date: '2027-11-18',
      code: '005930',
      orderType: 'limit',
      maxQty: 1,
      maxAmount: 100_000,
      allowExistingHolding: false,
      cancelProbe: false,
      policy: {
        ...basePolicy,
        session: { open: '15:45', close: '16:15' },
        exchangeNotice: undefined,
      },
    },
    initialState(),
    true,
    Date.parse('2027-11-10T10:00:00+09:00'),
  );
  const unconfirmedSessionItem = unconfirmedPreflight.items.find((i) => i.id === 'once-session')!;
  assert.equal(unconfirmedSessionItem.severity, 'block');
  assert.match(unconfirmedSessionItem.detail, /공식 정규장 공지 미입력\(Fail-Closed\)/);
  assert.doesNotMatch(unconfirmedSessionItem.detail, /09:00~15:30/);

  const confirmedPreflight = evaluateOncePreflight(
    {
      kind: 'once',
      date: '2027-11-18',
      code: '005930',
      orderType: 'limit',
      maxQty: 1,
      maxAmount: 100_000,
      allowExistingHolding: false,
      cancelProbe: false,
      policy: {
        ...basePolicy,
        session: { open: '15:45', close: '16:15' },
        exchangeNotice: csatNotice,
      },
    },
    initialState(),
    true,
    Date.parse('2027-11-10T10:00:00+09:00'),
  );
  const confirmedSessionItem = confirmedPreflight.items.find((i) => i.id === 'once-session')!;
  assert.equal(confirmedSessionItem.severity, 'ok');
  assert.match(confirmedSessionItem.detail, /실효 15:45~16:15 KST/);
  assert.match(confirmedSessionItem.detail, /공식 10:00~16:30 KST/);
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

test('R4: 공식 KRX·한국투자증권 공지 URL 검증이 hasValidSessionNotice와 exchangeNotice 입력 스키마에서 100% 일관 적용된다', () => {
  const rejectedUrls = [
    'https://evil.example/notice',
    'http://kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
    'https://user:pass@kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
    'https://kind.krx.co.kr.evil.example/notice',
    'not-a-url',
    '',
  ];
  const allowedUrls = [
    'https://kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
    'https://global.krx.co.kr/contents/GLB/05/0501/0501110000/GLB0501110000.jsp',
    'https://www.krx.co.kr/main/main.jsp',
    'https://securities.koreainvestment.com/main/Main.jsp',
  ];

  const csatBars = ['20271117', '20271118', '20271119'].map((date) => ({ date, volume: 100 }));

  for (const url of rejectedUrls) {
    const candidate = {
      date: '2027-11-18',
      open: '10:00',
      close: '16:30',
      source: url,
    };
    assert.equal(isOfficialKrxNoticeUrl(url), false, `비공식 URL 거부 필요: ${url}`);
    assert.equal(isValidSessionNoticeForDay('2027-11-18', candidate), false);
    assert.equal(
      hasValidSessionNotice('2027-11-18', () => candidate),
      false,
    );
    assert.equal(exchangeNotice.safeParse(candidate).success, false);
    assert.equal(
      verifyCalendar('20271117', '20271119', csatBars, (day) =>
        day === '2027-11-18' ? candidate : krxSessionNotice(day),
      ).verified,
      false,
    );
  }

  for (const url of allowedUrls) {
    const candidate = {
      date: '2027-11-18',
      open: '10:00',
      close: '16:30',
      source: url,
    };
    assert.equal(isOfficialKrxNoticeUrl(url), true, `공식 URL 허용 필요: ${url}`);
    assert.equal(isValidSessionNoticeForDay('2027-11-18', candidate), true);
    assert.equal(
      hasValidSessionNotice('2027-11-18', () => candidate),
      true,
    );
    assert.equal(exchangeNotice.safeParse(candidate).success, true);
    assert.equal(
      verifyCalendar('20271117', '20271119', csatBars, (day) =>
        day === '2027-11-18' ? candidate : krxSessionNotice(day),
      ).verified,
      true,
    );
  }
});

test('Phase 0-B P1-6: sessionBounds는 2026~2027 평일 KRX 휴장일·미공지 특수일·미검증 연도를 모두 Fail-Closed(null) 차단한다', () => {
  const fullDay = { open: '09:00', close: '15:30' };

  // 2026·2027 공식 평일 KRX 휴장일(설·추석·대체공휴일·연말휴장일) 전수 차단 검증
  for (const year of [2026, 2027] as const) {
    const holidays = getKrxHolidaysForYear(year);
    assert.ok(holidays.size > 0);
    for (const mmdd of holidays) {
      const iso = `${year}-${mmdd.slice(0, 2)}-${mmdd.slice(2, 4)}`;
      const ymd = `${year}${mmdd}`;
      assert.equal(
        sessionBounds(iso, fullDay),
        null,
        `평일 KRX 휴장일(${iso})에서 sessionBounds는 반드시 null(Fail-Closed)이어야 합니다.`,
      );
      assert.equal(
        sessionBounds(ymd, fullDay),
        null,
        `평일 KRX 휴장일(${ymd})에서 sessionBounds는 반드시 null(Fail-Closed)이어야 합니다.`,
      );
    }
  }

  // 주말, 미검증 연도(2025 이하 · 2028 이상 · 2099), 비정상 날짜 차단 검증
  for (const blockedDay of [
    '2026-11-28', // 토요일
    '2026-11-29', // 일요일
    '2025-06-04', // 운영 범위 이전(2025)
    '2028-01-03', // 미검증 연도(2028)
    '2099-01-05', // 미검증 미래 연도(2099)
    '2027-02-29', // 존재하지 않는 달력일
  ]) {
    assert.equal(
      sessionBounds(blockedDay, fullDay),
      null,
      `${blockedDay}에서 sessionBounds는 반드시 null(Fail-Closed)이어야 합니다.`,
    );
  }

  // 정상 거래일(2026-11-16, 2027-05-10) 및 확정 특수 개장일(2026-01-02, 2026-11-19)은 정상 교집합 반환
  const regular2027 = sessionBounds('2027-05-10', { open: '09:30', close: '15:00' });
  assert.deepEqual(regular2027, {
    start: Date.parse('2027-05-10T09:30:00+09:00'),
    end: Date.parse('2027-05-10T15:00:00+09:00'),
  });

  const jan2Special = sessionBounds('2026-01-02', { open: '09:00', close: '15:30' });
  assert.deepEqual(jan2Special, {
    start: Date.parse('2026-01-02T10:00:00+09:00'),
    end: Date.parse('2026-01-02T15:30:00+09:00'),
  });
  assert.equal(sessionBounds('2026-01-02', { open: '09:00', close: '09:55' }), null);

  // 평일 휴장일에 외부 공지가 강제 주입되더라도 거래일이 아니므로 Fail-Closed 유지
  const holidayNotice: ExchangeNotice = {
    date: '2027-02-08',
    open: '10:00',
    close: '15:30',
    source: 'https://kind.krx.co.kr/external/2027/02/01/invalid-holiday.htm',
  };
  assert.equal(sessionBounds('2027-02-08', fullDay, holidayNotice), null);
});
