/**
 * Alpha AB v1 사전 등록형 모의 전진 검증(Slice 3) — 순수 시간·달력 Fail-Closed 가드(M1·m5) ·
 * 이중 시세(raw + adjusted) 증분/260봉 재동기화 판정(B3) · 외부 타임스탬프 증인 다이제스트 검증(M3·n3) ·
 * 연금 적격 화이트리스트 검증(n1) 모듈.
 *
 * 경계 불변식 (`tests/research-boundary.test.ts` 강제):
 * - `process`, `fetch`, 기기 시계(`Date`), 파일시스템(`node:fs`), 운영 서버 모듈 접근 `0건`.
 * - 모든 시각·달력·시세 병합·다이제스트 검증을 100% 순수 결정론 함수로 수행한다.
 */
import {
  CALENDAR_VERIFIED_THROUGH,
  checkCalendarFreshness,
  isCalendarSnapshotFresh,
  isKrxTradingDay,
  krxTradingDates,
  resolveConfirmedKrxHours,
} from '../krx-calendar.ts';
import { addDays } from '../market-data.ts';
import {
  CORPORATE_ACTION_CROSS_CHECK_REL_TOL,
  compareAsciiLex,
} from '../quant/corporate-actions.ts';
import type { ExchangeNotice } from '../trading-policy.ts';
import type { ResearchDailyBar } from './alpha-2024-2026-types.ts';
import type { ResearchInstrumentKind } from './alpha-2024-2026-universe.ts';
import {
  FROZEN_2022_TOP40_STOCK_SPECS,
  FROZEN_FULL_1X_110_ETF_SPECS,
  FROZEN_PENSION_SPOT_1X_98_ETF_CODES,
  ForwardPaperError,
  canonicalJsonStringify,
  type FrozenAlphaForwardPaperConfig,
} from './alpha-forward-paper-types.ts';

/** 기본 최소 웜업 일봉 수 (R120·SMA60·ADV60 및 분할 재동기화 안전 창 260거래일). */
export const DEFAULT_FORWARD_DUAL_WARMUP_BARS = 260;

/** 260거래일 이상을 보장하는 전체 재동기화 달력일 룩백 (420 달력일 ≈ 280 KRX 거래일). */
export const DEFAULT_FULL_RESYNC_CALENDAR_DAYS = 420;

/** 증분 수집 시 수정주가 소급 변경 감지를 위한 중첩 달력일 폭 (14 달력일 ≈ 8~10 KRX 거래일). */
export const DEFAULT_INCREMENTAL_OVERLAP_CALENDAR_DAYS = 14;

/** 장후 정산 최소 허용 시각 (18:15 KST = 1095분, 시간외 단일가 18:00 종료 후 거래대금 확정 보장). */
export const MIN_POST_CLOSE_SETTLEMENT_KST_MINUTES = 18 * 60 + 15;

/** 정규장 확정 폐장 시각 이후 최소 추가 여유 시간 (분). */
export const POST_CONFIRMED_CLOSE_BUFFER_MINUTES = 10;

/** 익일(`T+1`) 장전 정산 복구 마감 시각 (08:00 KST = 480분). */
export const NEXT_DAY_SETTLEMENT_RECOVERY_DEADLINE_KST_MINUTES = 8 * 60;

/** 익일(`T+1`) 외부 증인 영수증 게시 마감 시각 (08:30 KST = 510분). */
export const NEXT_DAY_WITNESS_DEADLINE_KST_MINUTES = 8 * 60 + 30;

/** 일일 배치 종료/차단 상태 코드. */
export type ForwardBatchOutcomeCode =
  | 'BOOTSTRAPPED_AND_SEALED'
  | 'SETTLED_AND_SEALED'
  | 'SETTLED_SEAL_SKIPPED_DEADLINE'
  | 'SETTLED_AND_HALTED'
  | 'SETTLED_AND_PAUSED'
  | 'COMPLETED_244D'
  | 'CORP_ACTION_PENDING'
  | 'IDEMPOTENT_NOOP'
  | 'WITNESS_RETRY_ANCHORED'
  | 'WITNESS_RETRY_DEFERRED'
  | 'SKIPPED_NON_TRADING_DAY'
  | 'SKIPPED_INACTIVE_LIFECYCLE'
  | 'UNVERIFIED_KRX_SESSION_HOURS'
  | 'PRE_CLOSE_SETTLEMENT_FORBIDDEN'
  | 'KIS_LOCK_TIMEOUT_RETRY_LATER'
  | 'LEDGER_WRITER_BUSY'
  | 'PAUSED_WITNESS_OUTAGE'
  | 'RUN_NOT_BOOTSTRAPPED'
  | 'ALREADY_BOOTSTRAPPED'
  | 'INVALID_PENSION_WHITELIST';

export type ForwardBatchTimeGuardCode =
  | 'ALLOWED'
  | 'SKIPPED_NON_TRADING_DAY'
  | 'UNVERIFIED_KRX_SESSION_HOURS'
  | 'PRE_CLOSE_SETTLEMENT_FORBIDDEN';

export interface ForwardBatchTimeGuardResult {
  readonly allowed: boolean;
  readonly code: ForwardBatchTimeGuardCode;
  readonly exitCode: 0 | 1;
  readonly evalDate: string;
  readonly confirmedHours: { readonly open: string; readonly close: string } | null;
  readonly minPostCloseKstMinutes: number | null;
  readonly allowSettlementCollection: boolean;
  readonly allowWitnessRetry: boolean;
  readonly detail: string;
}

export interface ParsedKstTimestamp {
  readonly todayKst: string; // 'YYYY-MM-DD'
  readonly nowKstMinutes: number; // 0..1439
  readonly normalizedKstIso: string; // 'YYYY-MM-DDTHH:MM:SS+09:00'
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/**
 * 기기 시계(`Date`) 없이 순수 그레고리력 규칙으로 `YYYY-MM-DD` 또는 `YYYYMMDD` 문자열을 검증·정규화한다.
 */
export function normalizeStrictIsoDate(raw: string, label = 'date'): string {
  const trimmed = raw.trim();
  const iso = /^\d{8}$/.test(trimmed)
    ? `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`
    : trimmed;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `${label} 날짜 형식('${raw}')이 올바르지 않습니다(YYYY-MM-DD 필수).`,
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `${label} 달력 날짜('${raw}')가 유효하지 않습니다.`,
    );
  }
  return iso;
}

/** `YYYY-MM-DD`를 `YYYYMMDD`로 변환한다. */
export function isoToCompactYmd(isoDate: string): string {
  const norm = normalizeStrictIsoDate(isoDate);
  return `${norm.slice(0, 4)}${norm.slice(5, 7)}${norm.slice(8, 10)}`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * ISO-8601 타임스탬프(`YYYY-MM-DDTHH:MM[:SS][.sss](Z|+HH:MM|-HH:MM)`)를 `Date` 없이 KST(`+09:00`) 기준 날짜·분으로 파싱한다.
 */
export function parseIsoTimestampToKst(isoTimestamp: string): ParsedKstTimestamp {
  const m =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|([+-])(\d{2}):?(\d{2}))$/.exec(
      isoTimestamp.trim(),
    );
  if (!m) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `유효한 ISO-8601 타임스탬프(오프셋 포함)가 필요합니다: '${isoTimestamp}'`,
    );
  }
  const baseDate = normalizeStrictIsoDate(m[1]!, 'timestamp.date');
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  const ss = m[4] !== undefined ? Number(m[4]) : 0;
  if (hh > 23 || mm > 59 || ss > 59) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `타임스탬프 시각 범위가 올바르지 않습니다: '${isoTimestamp}'`,
    );
  }

  let offsetMinutes = 0;
  if (m[5] !== 'Z') {
    const sign = m[6] === '-' ? -1 : 1;
    const offH = Number(m[7]);
    const offM = Number(m[8]);
    if (offH > 23 || offM > 59) {
      throw new ForwardPaperError(
        'INVALID_CALENDAR_DAY',
        `타임스탬프 시간대 오프셋이 올바르지 않습니다: '${isoTimestamp}'`,
      );
    }
    offsetMinutes = sign * (offH * 60 + offM);
  }

  // KST(+09:00 = +540분)로의 상대 분 이동량 계산
  const deltaToKstMinutes = 9 * 60 - offsetMinutes;
  const totalMinutesFromBaseMidnight = hh * 60 + mm + deltaToKstMinutes;
  const dayShift = Math.floor(totalMinutesFromBaseMidnight / 1440);
  const kstMinutes = ((totalMinutesFromBaseMidnight % 1440) + 1440) % 1440;
  const shiftedYmd =
    dayShift === 0
      ? isoToCompactYmd(baseDate)
      : addDays(isoToCompactYmd(baseDate), dayShift);
  const todayKst = normalizeStrictIsoDate(shiftedYmd, 'kstDate');
  const kstH = Math.floor(kstMinutes / 60);
  const kstM = kstMinutes % 60;

  return {
    todayKst,
    nowKstMinutes: kstMinutes,
    normalizedKstIso: `${todayKst}T${pad2(kstH)}:${pad2(kstM)}:${pad2(ss)}+09:00`,
  };
}

function parseHhMmToMinutes(hhmm: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `유효하지 않은 HH:MM 시각 문자열입니다: '${hhmm}'`,
    );
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

function formatMinutesAsHhMm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

function isDateWithinVerifiedKrxCalendar(isoDate: string): boolean {
  if (compareAsciiLex(isoDate, CALENDAR_VERIFIED_THROUGH) > 0) {
    return false;
  }
  if (!isCalendarSnapshotFresh(isoDate)) {
    return false;
  }
  return checkCalendarFreshness(isoDate).fresh;
}

/**
 * S3-m1: 지정 기준일(`todayKst`)보다 엄격히 앞선 직전 KRX 개장 거래일(`YYYY-MM-DD`)을 조회한다.
 * - 평일 공휴일·연휴·주말을 모두 건너뛰어 실제 직전 거래일을 반환한다.
 */
export function resolvePreviousKrxTradingDate(todayKst: string): string | null {
  const normToday = normalizeStrictIsoDate(todayKst, 'todayKst');
  const todayYmd = isoToCompactYmd(normToday);
  const prevCalYmd = addDays(todayYmd, -1);
  const lookbackStartYmd = addDays(todayYmd, -40);
  const clampedStartYmd =
    compareAsciiLex(lookbackStartYmd, '20260101') < 0 ? '20260101' : lookbackStartYmd;
  if (compareAsciiLex(clampedStartYmd, prevCalYmd) > 0) {
    return null;
  }
  const dates = krxTradingDates(clampedStartYmd, prevCalYmd);
  if (dates.length === 0) return null;
  return normalizeStrictIsoDate(dates[dates.length - 1]!, 'prevKrxTradingDate');
}

/**
 * 지정 평가일(`evalDate`) 직후의 다음 KRX 개장 거래일(`targetExecDate`, `YYYY-MM-DD`)을 조회한다.
 */
export function resolveNextKrxTradingDateAfter(evalDate: string): string | null {
  const normEval = normalizeStrictIsoDate(evalDate, 'evalDate');
  const nextProbeFrom = addDays(isoToCompactYmd(normEval), 1);
  const futureDates = krxTradingDates(nextProbeFrom, CALENDAR_VERIFIED_THROUGH);
  if (futureDates.length === 0) return null;
  return normalizeStrictIsoDate(futureDates[0]!, 'nextKrxTradingDate');
}

/**
 * S3-m2: 평가일(`evalDate`)의 익일 주문서 봉인 마감(`targetExecDate 08:00 KST`) 경과 여부를 실시간 시각으로 판정한다.
 */
export function hasSettlementSealDeadlineExpired(params: {
  readonly evalDate: string;
  readonly todayKst: string;
  readonly nowKstMinutes: number;
}): boolean {
  const nextTradingDate = resolveNextKrxTradingDateAfter(params.evalDate);
  if (!nextTradingDate) return true;
  const todayIso = normalizeStrictIsoDate(params.todayKst, 'todayKst');
  const cmp = compareAsciiLex(todayIso, nextTradingDate);
  if (cmp > 0) return true;
  if (cmp < 0) return false;
  return params.nowKstMinutes >= NEXT_DAY_SETTLEMENT_RECOVERY_DEADLINE_KST_MINUTES;
}

/**
 * `M1` & `m5`: 장후 배치 실행 전 KRX 달력·특수 세션 시간·18:15 KST 확정 시각을 검증하는 Fail-Closed 가드.
 * - 주말·공휴일: `SKIPPED_NON_TRADING_DAY` (`exitCode = 0`)
 * - `CALENDAR_VERIFIED_THROUGH` 초과 / 미검증 연도 / 미공지 특수 세션일(`2027-01-04`, `2027-11-18` 등):
 *   `UNVERIFIED_KRX_SESSION_HOURS` (`exitCode = 1`)
 * - 당일 `max(18:15, confirmedClose + 10분)` 이전 또는 정규장·시간외 단일가 중 실행:
 *   `PRE_CLOSE_SETTLEMENT_FORBIDDEN` (`exitCode = 1`)
 */
export function evaluateForwardPaperBatchTimeGuard(params: {
  readonly todayKst: string;
  readonly nowKstMinutes: number;
  readonly explicitEvalDate?: string;
  readonly exchangeNotice?: ExchangeNotice;
  readonly mode?: 'bootstrap' | 'run' | 'retry-witness';
}): ForwardBatchTimeGuardResult {
  const todayKst = normalizeStrictIsoDate(params.todayKst, 'todayKst');
  const nowMin = params.nowKstMinutes;
  if (!Number.isInteger(nowMin) || nowMin < 0 || nowMin >= 1440) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `nowKstMinutes(${String(nowMin)})는 0..1439 범위의 정수여야 합니다.`,
    );
  }

  if (!isDateWithinVerifiedKrxCalendar(todayKst)) {
    return {
      allowed: false,
      code: 'UNVERIFIED_KRX_SESSION_HOURS',
      exitCode: 1,
      evalDate: params.explicitEvalDate
        ? normalizeStrictIsoDate(params.explicitEvalDate, 'explicitEvalDate')
        : todayKst,
      confirmedHours: null,
      minPostCloseKstMinutes: null,
      allowSettlementCollection: false,
      allowWitnessRetry: false,
      detail: `현재 KST 일자(${todayKst})가 검증된 KRX 달력 기한(${CALENDAR_VERIFIED_THROUGH}) 밖이어서 Fail-Closed 중단합니다.`,
    };
  }

  let evalDate: string;
  if (params.explicitEvalDate !== undefined && params.explicitEvalDate.trim().length > 0) {
    evalDate = normalizeStrictIsoDate(params.explicitEvalDate, 'explicitEvalDate');
    if (!isDateWithinVerifiedKrxCalendar(evalDate)) {
      return {
        allowed: false,
        code: 'UNVERIFIED_KRX_SESSION_HOURS',
        exitCode: 1,
        evalDate,
        confirmedHours: null,
        minPostCloseKstMinutes: null,
        allowSettlementCollection: false,
        allowWitnessRetry: false,
        detail: `대상 평가일(${evalDate})이 검증된 KRX 달력 기한(${CALENDAR_VERIFIED_THROUGH}) 밖이어서 Fail-Closed 중단합니다.`,
      };
    }
  } else if (
    params.mode !== 'bootstrap' &&
    nowMin >= 7 * 60 &&
    nowMin <= NEXT_DAY_WITNESS_DEADLINE_KST_MINUTES
  ) {
    // S3-m1: 익일 아침 보조 타이머 슬롯(07:00..08:30 KST)은 단순 직전 달력일이 아닌 직전 KRX 개장 거래일(T)을 대상으로 한다.
    const prevTradingIso = resolvePreviousKrxTradingDate(todayKst);
    if (prevTradingIso === null) {
      return {
        allowed: false,
        code: 'SKIPPED_NON_TRADING_DAY',
        exitCode: 0,
        evalDate: todayKst,
        confirmedHours: null,
        minPostCloseKstMinutes: null,
        allowSettlementCollection: false,
        allowWitnessRetry: false,
        detail: `기준일(${todayKst}) 이전에 검증된 직전 KRX 거래일이 없어 스킵합니다.`,
      };
    }
    evalDate = prevTradingIso;
    if (!isDateWithinVerifiedKrxCalendar(evalDate)) {
      return {
        allowed: false,
        code: 'UNVERIFIED_KRX_SESSION_HOURS',
        exitCode: 1,
        evalDate,
        confirmedHours: null,
        minPostCloseKstMinutes: null,
        allowSettlementCollection: false,
        allowWitnessRetry: false,
        detail: `보조 슬롯 직전 거래일(${evalDate})이 검증된 KRX 달력 기한(${CALENDAR_VERIFIED_THROUGH}) 밖이어서 Fail-Closed 중단합니다.`,
      };
    }
  } else {
    evalDate = todayKst;
  }

  // 주말·공휴일 여부 확인 (달력 신선도 검증 통과 이후이므로 미검증 연도와 혼동되지 않음)
  if (!isKrxTradingDay(evalDate)) {
    return {
      allowed: false,
      code: 'SKIPPED_NON_TRADING_DAY',
      exitCode: 0,
      evalDate,
      confirmedHours: null,
      minPostCloseKstMinutes: null,
      allowSettlementCollection: false,
      allowWitnessRetry: false,
      detail: `${evalDate}은(는) KRX 휴장일(주말·공휴일)이므로 KIS 호출 0건으로 스킵합니다.`,
    };
  }

  // 특수 개장일 공식 세션 시각 공지 검증
  const confirmedHours = resolveConfirmedKrxHours(evalDate, params.exchangeNotice);
  if (confirmedHours === null) {
    return {
      allowed: false,
      code: 'UNVERIFIED_KRX_SESSION_HOURS',
      exitCode: 1,
      evalDate,
      confirmedHours: null,
      minPostCloseKstMinutes: null,
      allowSettlementCollection: false,
      allowWitnessRetry: false,
      detail: `KRX 특수 세션일(${evalDate})의 공식 개장·폐장 시각 공지가 미확인 상태이므로 KIS·원장 접촉 전 Fail-Closed 중단합니다.`,
    };
  }

  // 익일(targetExecDate) 달력 검증 가능 여부 확인 (연말 마지막 거래일에 차기 연도 달력 미갱신 시 선제 차단)
  const nextProbeFrom = addDays(isoToCompactYmd(evalDate), 1);
  const futureTradingDates = krxTradingDates(nextProbeFrom, CALENDAR_VERIFIED_THROUGH);
  if (futureTradingDates.length === 0) {
    return {
      allowed: false,
      code: 'UNVERIFIED_KRX_SESSION_HOURS',
      exitCode: 1,
      evalDate,
      confirmedHours,
      minPostCloseKstMinutes: null,
      allowSettlementCollection: false,
      allowWitnessRetry: false,
      detail: `평가일(${evalDate}) 이후 다음 KRX 거래일이 검증 기한(${CALENDAR_VERIFIED_THROUGH}) 내에 존재하지 않아 Fail-Closed 중단합니다.`,
    };
  }

  const closeMinutes = parseHhMmToMinutes(confirmedHours.close);
  const minPostCloseMinutes = Math.max(
    MIN_POST_CLOSE_SETTLEMENT_KST_MINUTES,
    closeMinutes + POST_CONFIRMED_CLOSE_BUFFER_MINUTES,
  );

  if (compareAsciiLex(evalDate, todayKst) > 0) {
    return {
      allowed: false,
      code: 'PRE_CLOSE_SETTLEMENT_FORBIDDEN',
      exitCode: 1,
      evalDate,
      confirmedHours,
      minPostCloseKstMinutes: minPostCloseMinutes,
      allowSettlementCollection: false,
      allowWitnessRetry: false,
      detail: `미래 거래일(${evalDate} > ${todayKst}) 사전 정산·봉인은 금지됩니다.`,
    };
  }

  if (evalDate === todayKst) {
    if (nowMin < minPostCloseMinutes) {
      return {
        allowed: false,
        code: 'PRE_CLOSE_SETTLEMENT_FORBIDDEN',
        exitCode: 1,
        evalDate,
        confirmedHours,
        minPostCloseKstMinutes: minPostCloseMinutes,
        allowSettlementCollection: false,
        allowWitnessRetry: false,
        detail: `당일(${evalDate}) 장후 정산 허용 시각(${formatMinutesAsHhMm(minPostCloseMinutes)} KST, 정규장 마감 ${confirmedHours.close} + 10분 및 18:15 이후) 이전(${formatMinutesAsHhMm(nowMin)} KST) 실행이 거부되었습니다.`,
      };
    }
    return {
      allowed: true,
      code: 'ALLOWED',
      exitCode: 0,
      evalDate,
      confirmedHours,
      minPostCloseKstMinutes: minPostCloseMinutes,
      allowSettlementCollection: true,
      allowWitnessRetry: true,
      detail: 'POST_CLOSE_WINDOW_VERIFIED',
    };
  }

  // evalDate < todayKst (익일 보조 슬롯 또는 사후 복구 실행)
  if (isKrxTradingDay(todayKst)) {
    const todayHours = resolveConfirmedKrxHours(todayKst, params.exchangeNotice);
    if (todayHours === null) {
      return {
        allowed: false,
        code: 'UNVERIFIED_KRX_SESSION_HOURS',
        exitCode: 1,
        evalDate,
        confirmedHours,
        minPostCloseKstMinutes: minPostCloseMinutes,
        allowSettlementCollection: false,
        allowWitnessRetry: false,
        detail: `당일(${todayKst}) KRX 특수 세션 시각이 미확인 상태여서 장중 충돌 방지를 위해 Fail-Closed 중단합니다.`,
      };
    }
    const todayCloseMin = parseHhMmToMinutes(todayHours.close);
    const todayMinPostClose = Math.max(
      MIN_POST_CLOSE_SETTLEMENT_KST_MINUTES,
      todayCloseMin + POST_CONFIRMED_CLOSE_BUFFER_MINUTES,
    );

    if (nowMin < NEXT_DAY_SETTLEMENT_RECOVERY_DEADLINE_KST_MINUTES) {
      return {
        allowed: true,
        code: 'ALLOWED',
        exitCode: 0,
        evalDate,
        confirmedHours,
        minPostCloseKstMinutes: minPostCloseMinutes,
        allowSettlementCollection: true,
        allowWitnessRetry: true,
        detail: 'MORNING_PRE_OPEN_RECOVERY_WINDOW_VERIFIED',
      };
    }

    if (nowMin <= NEXT_DAY_WITNESS_DEADLINE_KST_MINUTES) {
      return {
        allowed: true,
        code: 'ALLOWED',
        exitCode: 0,
        evalDate,
        confirmedHours,
        minPostCloseKstMinutes: minPostCloseMinutes,
        allowSettlementCollection: false,
        allowWitnessRetry: true,
        detail: 'MORNING_WITNESS_ONLY_WINDOW_VERIFIED',
      };
    }

    if (nowMin < todayMinPostClose) {
      return {
        allowed: false,
        code: 'PRE_CLOSE_SETTLEMENT_FORBIDDEN',
        exitCode: 1,
        evalDate,
        confirmedHours,
        minPostCloseKstMinutes: todayMinPostClose,
        allowSettlementCollection: false,
        allowWitnessRetry: false,
        detail: `당일(${todayKst}) 정규장·시간외 단일가 진행 시간대(${formatMinutesAsHhMm(nowMin)} < ${formatMinutesAsHhMm(todayMinPostClose)} KST)에는 과거 일자(${evalDate}) 정산 배치도 실행할 수 없습니다.`,
      };
    }
  }

  return {
    allowed: true,
    code: 'ALLOWED',
    exitCode: 0,
    evalDate,
    confirmedHours,
    minPostCloseKstMinutes: minPostCloseMinutes,
    allowSettlementCollection: true,
    allowWitnessRetry: true,
    detail: 'OFF_SESSION_RECOVERY_WINDOW_VERIFIED',
  };
}

/**
 * 봉인된 주문서(`targetExecDate`)의 외부 증인 게시 마감(`targetExecDate 08:30 KST`) 초과 여부를 판정한다.
 */
export function hasWitnessDeadlineExpired(params: {
  readonly targetExecDate: string;
  readonly todayKst: string;
  readonly nowKstMinutes: number;
}): boolean {
  const targetIso = normalizeStrictIsoDate(params.targetExecDate, 'targetExecDate');
  const todayIso = normalizeStrictIsoDate(params.todayKst, 'todayKst');
  const cmp = compareAsciiLex(todayIso, targetIso);
  if (cmp > 0) return true;
  if (cmp < 0) return false;
  return params.nowKstMinutes > NEXT_DAY_WITNESS_DEADLINE_KST_MINUTES;
}

// ============================================================================
// 외부 타임스탬프 증인 다이제스트 스키마 및 민감정보 유출 원천 차단 검증 (M3 · n3)
// ============================================================================

/** 외부 증인 채널에 게시되는 유일한 8개 공개 다이제스트 페이로드(종목명·계좌·비밀키 미포함). */
export interface ForwardWitnessDigestPayload {
  readonly runId: string;
  readonly execDate: string;
  readonly stepIndex: number;
  readonly configFreezeSha256: string;
  readonly inputBarsSnapshotSha256: string;
  readonly settlementRecordSha256: string | null;
  readonly nextIntentRecordSha256: string;
  readonly gitCommitSha: string;
}

const EXPECTED_WITNESS_DIGEST_KEYS: readonly string[] = Object.freeze([
  'configFreezeSha256',
  'execDate',
  'gitCommitSha',
  'inputBarsSnapshotSha256',
  'nextIntentRecordSha256',
  'runId',
  'settlementRecordSha256',
  'stepIndex',
]);

const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const GIT_COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{7,40}|unknown)$/;
const SAFE_RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,96}$/;

/**
 * 외부 게시용 증인 다이제스트 객체를 생성하고 허용된 8개 필드 외 임의 데이터나 비밀값 혼입을 Fail-Closed 차단한다.
 */
export function buildSanitizedWitnessDigestPayload(
  input: ForwardWitnessDigestPayload,
  forbiddenSecrets: readonly string[] = [],
): ForwardWitnessDigestPayload {
  const keys = Object.keys(input).sort(compareAsciiLex);
  if (
    keys.length !== EXPECTED_WITNESS_DIGEST_KEYS.length ||
    keys.some((k, idx) => k !== EXPECTED_WITNESS_DIGEST_KEYS[idx])
  ) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `증인 다이제스트 키 목록이 동결 규격과 일치하지 않습니다(${keys.join(', ')}).`,
    );
  }

  const runId = input.runId.trim();
  if (!SAFE_RUN_ID_PATTERN.test(runId)) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `증인 다이제스트 runId('${input.runId}') 형식이 허용 범위를 벗어났습니다.`,
    );
  }
  const execDate = normalizeStrictIsoDate(input.execDate, 'witness.execDate');
  if (!Number.isSafeInteger(input.stepIndex) || input.stepIndex < 0) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `증인 다이제스트 stepIndex(${String(input.stepIndex)})는 0 이상의 정수여야 합니다.`,
    );
  }
  if (!HEX64_PATTERN.test(input.configFreezeSha256)) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      '증인 다이제스트 configFreezeSha256이 64자리 소문자 SHA-256이 아닙니다.',
    );
  }
  if (!HEX64_PATTERN.test(input.inputBarsSnapshotSha256)) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      '증인 다이제스트 inputBarsSnapshotSha256이 64자리 소문자 SHA-256이 아닙니다.',
    );
  }
  if (
    input.settlementRecordSha256 !== null &&
    !HEX64_PATTERN.test(input.settlementRecordSha256)
  ) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      '증인 다이제스트 settlementRecordSha256이 null 또는 64자리 소문자 SHA-256이 아닙니다.',
    );
  }
  if (!HEX64_PATTERN.test(input.nextIntentRecordSha256)) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      '증인 다이제스트 nextIntentRecordSha256이 64자리 소문자 SHA-256이 아닙니다.',
    );
  }
  const gitCommitSha = input.gitCommitSha.trim().toLowerCase();
  if (!GIT_COMMIT_SHA_PATTERN.test(gitCommitSha)) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `증인 다이제스트 gitCommitSha('${input.gitCommitSha}')가 유효한 커밋 해시 형식이 아닙니다.`,
    );
  }

  const payload: ForwardWitnessDigestPayload = Object.freeze({
    runId,
    execDate,
    stepIndex: input.stepIndex,
    configFreezeSha256: input.configFreezeSha256,
    inputBarsSnapshotSha256: input.inputBarsSnapshotSha256,
    settlementRecordSha256: input.settlementRecordSha256,
    nextIntentRecordSha256: input.nextIntentRecordSha256,
    gitCommitSha,
  });

  const serialized = canonicalJsonStringify(payload);
  for (const secret of forbiddenSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4 && serialized.includes(trimmed)) {
      throw new ForwardPaperError(
        'ENGINE_INVARIANT_BUG_OR_TAMPER',
        '증인 다이제스트 직렬화 본문에 민감 자격증명 문자열이 감지되어 게시를 즉시 차단했습니다.',
      );
    }
  }

  return payload;
}

// ============================================================================
// 이중 시세(raw + adjusted) 수집 대상 유니버스 도출 및 증분/260봉 재동기화 판정 (B3)
// ============================================================================

export interface ForwardCollectorSymbolSpec {
  readonly code: string;
  readonly name: string;
  readonly instrumentKind: ResearchInstrumentKind;
}

const KNOWN_STOCK_NAME_BY_CODE: ReadonlyMap<string, string> = new Map(
  FROZEN_2022_TOP40_STOCK_SPECS.map((s) => [s.code, s.name]),
);
const KNOWN_ETF_NAME_BY_CODE: ReadonlyMap<string, string> = new Map(
  FROZEN_FULL_1X_110_ETF_SPECS.map((s) => [s.code, s.name]),
);

/**
 * 동결 설정(`FrozenAlphaForwardPaperConfig`)과 현재 보유 종목 집합으로부터
 * 일일 이중 시세(`raw` + `adjusted`) 수집 대상 유니버스(기본: 보통주 40종 + ETF 110종 = 150종)를 결정론적으로 도출한다.
 */
export function resolveForwardCollectorUniverseSpecs(
  config: FrozenAlphaForwardPaperConfig,
  extraHeldSpecs: readonly ForwardCollectorSymbolSpec[] = [],
): readonly ForwardCollectorSymbolSpec[] {
  const byCode = new Map<string, ForwardCollectorSymbolSpec>();

  for (const code of config.stock2022Top40Codes) {
    const c = code.trim();
    if (!c) continue;
    byCode.set(c, {
      code: c,
      name: KNOWN_STOCK_NAME_BY_CODE.get(c) ?? `STOCK_${c}`,
      instrumentKind: 'stock',
    });
  }

  const etfCodeGroups: readonly (readonly string[])[] = [
    config.etfFull1x110Codes,
    config.pensionEligibleSpot98Codes,
    config.pensionEligibleWhitelist ?? [],
    [config.bm1Code, config.bm2Code],
  ];
  for (const grp of etfCodeGroups) {
    for (const code of grp) {
      const c = code.trim();
      if (!c || byCode.has(c)) continue;
      byCode.set(c, {
        code: c,
        name: KNOWN_ETF_NAME_BY_CODE.get(c) ?? `ETF_${c}`,
        instrumentKind: 'etf',
      });
    }
  }

  for (const extra of extraHeldSpecs) {
    const c = extra.code.trim();
    if (!c || byCode.has(c)) continue;
    byCode.set(c, {
      code: c,
      name: extra.name,
      instrumentKind: extra.instrumentKind,
    });
  }

  return Object.freeze(
    Array.from(byCode.values()).sort((a, b) => compareAsciiLex(a.code, b.code)),
  );
}

export interface DualSeriesFetchPlan {
  readonly mode: 'full_resync' | 'incremental';
  readonly fromYmd: string;
  readonly toYmd: string;
  readonly reason: string;
}

/**
 * 로컬 이중 일봉 캐시 상태에 따라 전체 260봉 룩백 조회 또는 증분 중첩 조회 구간을 산출한다.
 */
export function planDualSeriesFetchWindow(params: {
  readonly evalYmd: string;
  readonly cachedRawBars: readonly ResearchDailyBar[] | null;
  readonly cachedAdjustedBars: readonly ResearchDailyBar[] | null;
  readonly minWarmupBars?: number;
  readonly fullLookbackCalendarDays?: number;
  readonly incrementalOverlapCalendarDays?: number;
}): DualSeriesFetchPlan {
  const minWarmup = params.minWarmupBars ?? DEFAULT_FORWARD_DUAL_WARMUP_BARS;
  const fullCalDays =
    params.fullLookbackCalendarDays ?? DEFAULT_FULL_RESYNC_CALENDAR_DAYS;
  const overlapCalDays =
    params.incrementalOverlapCalendarDays ??
    DEFAULT_INCREMENTAL_OVERLAP_CALENDAR_DAYS;

  const rawPrior =
    params.cachedRawBars?.filter((b) => b.date <= params.evalYmd) ?? [];
  const adjPrior =
    params.cachedAdjustedBars?.filter((b) => b.date <= params.evalYmd) ?? [];

  if (rawPrior.length < minWarmup || adjPrior.length < minWarmup) {
    return {
      mode: 'full_resync',
      fromYmd: addDays(params.evalYmd, -fullCalDays),
      toYmd: params.evalYmd,
      reason: `CACHE_WARMUP_INSUFFICIENT(raw=${rawPrior.length},adj=${adjPrior.length}<${minWarmup})`,
    };
  }

  const lastRawDate = rawPrior[rawPrior.length - 1]!.date;
  const lastAdjDate = adjPrior[adjPrior.length - 1]!.date;
  const anchorYmd =
    compareAsciiLex(lastRawDate, lastAdjDate) <= 0 ? lastRawDate : lastAdjDate;
  const candidateFrom = addDays(anchorYmd, -overlapCalDays);
  const fromYmd =
    compareAsciiLex(candidateFrom, params.evalYmd) <= 0
      ? candidateFrom
      : params.evalYmd;

  return {
    mode: 'incremental',
    fromYmd,
    toYmd: params.evalYmd,
    reason: `INCREMENTAL_FROM_${fromYmd}`,
  };
}

function mergeBarsByDateUpTo(
  existing: readonly ResearchDailyBar[],
  incoming: readonly ResearchDailyBar[],
  maxYmd: string,
): ResearchDailyBar[] {
  const byDate = new Map<string, ResearchDailyBar>();
  for (const b of existing) {
    if (compareAsciiLex(b.date, maxYmd) <= 0) {
      byDate.set(b.date, b);
    }
  }
  for (const b of incoming) {
    if (compareAsciiLex(b.date, maxYmd) <= 0) {
      byDate.set(b.date, b);
    }
  }
  return Array.from(byDate.values()).sort((a, b) => compareAsciiLex(a.date, b.date));
}

export interface IncrementalDualMergeEvaluation {
  readonly needsFullResync: boolean;
  readonly resyncReason: string | null;
  readonly mergedRawBars: readonly ResearchDailyBar[];
  readonly mergedAdjustedBars: readonly ResearchDailyBar[];
}

/**
 * 증분 수집된 `raw` / `adjusted` 일봉과 기존 캐시의 중첩 구간을 대조해
 * 액면분할·병합·무상증자 등 KIS 수정주가(`FID_ORG_ADJ_PRC="0"`) 소급 재조정 여부를 탐지한다.
 * - 중첩 일자의 수정주가(`open/high/low/close`)가 1원이라도 변경되었거나,
 *   캐시 경계 전후 `adjusted / raw` 비율이 `1e-3`을 초과해 급변했는데 과거 캐시가 미갱신된 경우
 *   즉시 `needsFullResync: true`를 반환해 260봉 전체 재동기화를 유발한다.
 */
export function evaluateIncrementalDualSeriesMerge(params: {
  readonly evalYmd: string;
  readonly cachedRawBars: readonly ResearchDailyBar[];
  readonly cachedAdjustedBars: readonly ResearchDailyBar[];
  readonly incrementalRawBars: readonly ResearchDailyBar[];
  readonly incrementalAdjustedBars: readonly ResearchDailyBar[];
}): IncrementalDualMergeEvaluation {
  const cachedAdjByDate = new Map<string, ResearchDailyBar>();
  for (const b of params.cachedAdjustedBars) {
    if (compareAsciiLex(b.date, params.evalYmd) <= 0) {
      cachedAdjByDate.set(b.date, b);
    }
  }

  for (const incAdj of params.incrementalAdjustedBars) {
    if (compareAsciiLex(incAdj.date, params.evalYmd) > 0) continue;
    const prevCached = cachedAdjByDate.get(incAdj.date);
    if (
      prevCached &&
      (prevCached.open !== incAdj.open ||
        prevCached.high !== incAdj.high ||
        prevCached.low !== incAdj.low ||
        prevCached.close !== incAdj.close)
    ) {
      return {
        needsFullResync: true,
        resyncReason: `OVERLAP_ADJUSTED_BAR_MODIFIED(date=${incAdj.date},oldClose=${prevCached.close},newClose=${incAdj.close})`,
        mergedRawBars: [],
        mergedAdjustedBars: [],
      };
    }
  }

  const mergedRawBars = mergeBarsByDateUpTo(
    params.cachedRawBars,
    params.incrementalRawBars,
    params.evalYmd,
  );
  const mergedAdjustedBars = mergeBarsByDateUpTo(
    params.cachedAdjustedBars,
    params.incrementalAdjustedBars,
    params.evalYmd,
  );

  // 경계 전후 adjusted/raw 계수 연속성 보조 검사 (중첩 봉이 휴장 등으로 비었을 때도 분할 경계를 포착)
  const priorCachedAdj = params.cachedAdjustedBars
    .filter((b) => compareAsciiLex(b.date, params.evalYmd) <= 0 && b.close > 0)
    .at(-1);
  const priorCachedRaw = priorCachedAdj
    ? params.cachedRawBars.find((b) => b.date === priorCachedAdj.date && b.close > 0)
    : undefined;
  const latestAdj = mergedAdjustedBars.filter((b) => b.close > 0).at(-1);
  const latestRaw = latestAdj
    ? mergedRawBars.find((b) => b.date === latestAdj.date && b.close > 0)
    : undefined;

  if (
    priorCachedAdj &&
    priorCachedRaw &&
    latestAdj &&
    latestRaw &&
    compareAsciiLex(priorCachedAdj.date, latestAdj.date) < 0
  ) {
    const prevFactor = priorCachedAdj.close / priorCachedRaw.close;
    const currFactor = latestAdj.close / latestRaw.close;
    const relDrift = Math.abs(currFactor / prevFactor - 1);
    if (relDrift > CORPORATE_ACTION_CROSS_CHECK_REL_TOL) {
      return {
        needsFullResync: true,
        resyncReason: `ADJ_OVER_RAW_FACTOR_DRIFT(${priorCachedAdj.date}->${latestAdj.date},drift=${relDrift.toFixed(6)})`,
        mergedRawBars: [],
        mergedAdjustedBars: [],
      };
    }
  }

  return {
    needsFullResync: false,
    resyncReason: null,
    mergedRawBars,
    mergedAdjustedBars,
  };
}

// ============================================================================
// 부트스트랩 연금저축 적격 화이트리스트 파일 파서·검증기 (n1)
// ============================================================================

const FROZEN_PENSION_98_SET: ReadonlySet<string> = new Set(
  FROZEN_PENSION_SPOT_1X_98_ETF_CODES,
);

/**
 * `--pension-whitelist-file` 원문(JSON 배열 / `{ codes: [...] }` / 줄바꿈 구분 텍스트)을 파싱하고,
 * 모든 종목이 동결된 연금 적격 비파생 실물 현물 `1x` ETF 98종 부분집합인지 검증한다.
 */
export function parseAndValidatePensionWhitelistText(rawText: string): readonly string[] {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    throw new Error('INVALID_PENSION_WHITELIST: 연금 화이트리스트 파일이 비어 있습니다.');
  }

  let rawEntries: unknown[];
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `INVALID_PENSION_WHITELIST: JSON 구문 파싱 실패(${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (Array.isArray(parsed)) {
      rawEntries = parsed;
    } else if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { codes?: unknown }).codes)
    ) {
      rawEntries = (parsed as { codes: unknown[] }).codes;
    } else {
      throw new Error(
        'INVALID_PENSION_WHITELIST: JSON 화이트리스트는 문자열 배열 또는 { "codes": [...] } 형식이어야 합니다.',
      );
    }
  } else {
    rawEntries = trimmed
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, '').trim())
      .filter((line) => line.length > 0);
  }

  const deduped = new Set<string>();
  for (const item of rawEntries) {
    if (typeof item !== 'string' || !/^\d{6}$/.test(item.trim())) {
      throw new Error(
        `INVALID_PENSION_WHITELIST: 유효하지 않은 6자리 종목코드('${String(item)}')가 포함되어 있습니다.`,
      );
    }
    const code = item.trim();
    if (!FROZEN_PENSION_98_SET.has(code)) {
      throw new Error(
        `INVALID_PENSION_WHITELIST: 종목 '${code}'은(는) 사전 등록된 연금저축 적격 비파생 실물 1x ETF 98종에 속하지 않습니다(파생·미등록 ETF 편입 차단).`,
      );
    }
    deduped.add(code);
  }

  if (deduped.size === 0) {
    throw new Error(
      'INVALID_PENSION_WHITELIST: 최소 1개 이상의 유효한 연금 적격 ETF 코드가 필요합니다.',
    );
  }

  return Object.freeze(Array.from(deduped).sort(compareAsciiLex));
}
