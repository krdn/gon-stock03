import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfirmedKrxHours } from '../shared/krx-calendar.ts';
import type { KisOrderbook } from '../shared/model.ts';
import type { ExchangeNotice } from '../shared/trading-policy.ts';

/** KIS `H0STCNT0` 실시간 국내주식 체결 페이로드 고정 컬럼 수. */
export const H0STCNT0_FIELD_COUNT = 47;

/**
 * KIS `H0STCNT0` 47개 필드 중 기존 5개 핵심 필드 및 미시구조 추출 대상 인덱스 매핑.
 */
export const H0STCNT0_INDEX = {
  /** 유가증권 단축 종목코드 (`MKSC_SHRN_ISCD`) */
  CODE: 0,
  /** 주식 체결 시각 `HHMMSS` (`STCK_CNTG_HOUR`) */
  CNTG_HOUR: 1,
  /** 주식 현재가·체결가 (`STCK_PRPR`) */
  PRICE: 2,
  /** 당일 가중 평균 주식 가격 (`WGHN_AVRG_STCK_PRC`, 누적 VWAP 보조) */
  REPORTED_VWAP: 6,
  /** 당일 시가 (`STCK_OPRC`) */
  OPEN_PRICE: 7,
  /** 단건 체결 거래량 (`CNTG_VOL`) */
  CNTG_VOL: 12,
  /** 누적 거래량 (`ACML_VOL`) */
  ACML_VOL: 13,
  /** 체결강도 % (`CTTR`) */
  CTTR: 18,
  /** 체결구분 (`CCLD_DVSN`: `'1'` 매수주도, `'3'` 장전·단일가, `'5'` 매도주도) */
  CCLD_DVSN: 21,
  /** 주식 영업 일자 `YYYYMMDD` (`STCK_BSOP_DATE`) */
  BSOP_DATE: 33,
  /** 거래정지 여부 `'Y'` / `'N'` (`TRHT_YN`) */
  TRHT_YN: 35,
} as const;

/** 일자별 최대 추적 종목 수 기본 상한 (O(1) 유한 메모리 보호). */
export const DEFAULT_MAX_MICROSTRUCTURE_SYMBOLS_PER_DAY = 500;
/** 인메모리 보관 최대 거래일 수 기본 상한 (일자 롤오버 자동 퇴거). */
export const DEFAULT_MAX_MICROSTRUCTURE_RETAINED_DAYS = 7;

/** `H0STCNT0` 체결구분(`CCLD_DVSN`) 정규화 타입. */
export type H0stcnt0TradeSide = 'buy' | 'sell' | 'auction' | 'unknown';

/**
 * `H0STCNT0` 47개 원시 필드에서 추출한 체결 틱 DTO.
 * 기존 5개 핵심 필드(`code`, `cntgHour`, `price`, `acmlVol`, `halted`)와 미시구조 필드를 함께 담는다.
 */
export interface ParsedH0stcnt0MicrostructureTick {
  /** 6자리 종목코드 (예: `'005930'`, `'00088K'`) */
  code: string;
  /** 영업일 (`YYYY-MM-DD`, KST) */
  date: string;
  /** 원문 영업일 (`YYYYMMDD`) */
  bsopDate: string;
  /** 체결 시각 (`HHMMSS`, KST) */
  cntgHour: string;
  /** 체결가 (원, 양의 안전 정수) */
  price: number;
  /** 누적 거래량 (`ACML_VOL`, 주) */
  acmlVol: number;
  /** 단건 체결량 (`CNTG_VOL`, 주; 비수치 시 `null`) */
  cntgVol: number | null;
  /** 체결강도 (`CTTR`, %; 미제공·비수치 시 `null`) */
  cttr: number | null;
  /** 체결구분 (`'1'` -> `'buy'`, `'5'` -> `'sell'`, `'3'` -> `'auction'`, 그 외 `'unknown'`) */
  side: H0stcnt0TradeSide;
  /** 매수주도 체결 여부 (`CCLD_DVSN === '1'`) */
  isBuyDriven: boolean;
  /** 매도주도 체결 여부 (`CCLD_DVSN === '5'`) */
  isSellDriven: boolean;
  /** KIS 보고 가중평균가 (`WGHN_AVRG_STCK_PRC`, 양수일 때만 유효, 그 외 `null`) */
  reportedVwap: number | null;
  /** KIS 보고 당일 시가 (`STCK_OPRC`, 양수일 때만 유효, 그 외 `null`) */
  sessionOpenPrice: number | null;
  /** 거래정지 여부 (`TRHT_YN === 'Y'`) */
  halted: boolean;
}

/**
 * 종목별·거래일별 장후 미시구조 요약 DTO (후속 PR-0B2 `pit_microstructure_daily` 테이블과 1:1 정합).
 */
export interface MicrostructureDailySummary {
  /** 6자리 종목코드 */
  code: string;
  /** 거래일 (`YYYY-MM-DD`, KST) */
  date: string;
  /** 장초 30분(기본 `09:00`~`09:30`) 수익률 `(open30Last - openBase) / openBase` */
  open30Ret: number | null;
  /** 마지막 체결가(종가) 대비 당일 VWAP 괴리율 `(close - vwap) / vwap` */
  vwapDev: number | null;
  /** 유효 체결강도(`CTTR`) 산술평균 */
  cttrMean: number | null;
  /** 장마감 기준(최신 유효) 10호가 잔량 불균형 `(bidQty - askQty) / (bidQty + askQty)` */
  obiClose: number | null;
  /** 방향 분류된 체결량 중 매수주도 체결량 비율 `buyVol / (buyVol + sellVol)` */
  buyVolumeRatio: number | null;
  /** 누적 유효 체결 틱 수 */
  tickCount: number;
  /** 누적 10호가 관측 샘플 수 */
  orderbookSampleCount: number;
}

export interface MicrostructureAggregatorOptions {
  /** 거래일당 추적할 최대 종목 수 (기본 `500`) */
  maxSymbolsPerDay?: number;
  /** 롤오버 시 메모리에 유지할 최대 거래일 수 (기본 `7`) */
  maxRetainedDays?: number;
  /** 기본 정규장 개장 시각 `HH:MM` (기본 `'09:00'`) */
  defaultSessionOpenHm?: string;
}

/** 호가 불균형 집계 입력 최소 계약 (`KisOrderbook` 호환). */
export interface OrderbookImbalanceSample {
  code: string;
  totalBidQty: number;
  totalAskQty: number;
  observedAt: string;
  asprTime?: string | null;
}

/** 일별 미시구조 요약 조회·수거 필터 옵션. */
export interface MicrostructureSummaryQueryOptions {
  /**
   * `true`로 지정하면 호가만 관측되고 체결 틱이 없는(`tickCount === 0`) 누적 상태도 함께 반환한다.
   * 기본값은 `false`(`tickCount > 0`인 실제 체결 발생 종목만 반환하여 PIT 웨어하우스 오염 차단).
   */
  includeZeroTick?: boolean;
}

/** KRX 정규장 10호가(`obiClose`) 세션 가드 판정 결과. */
export type KrxOrderbookSessionCheckResult =
  | {
      allowed: true;
      date: string;
      kstHms: string;
      openHms: string;
      closeHms: string;
    }
  | {
      allowed: false;
      reason:
        | 'invalid_observed_at'
        | 'explicit_date_mismatch'
        | 'non_trading_day_or_unconfirmed_session'
        | 'outside_regular_session_hours'
        | 'invalid_aspr_time'
        | 'aspr_time_outside_regular_session';
    };

/**
 * 라이브 서버(`sharedMicrostructureAggregator`)와 별도 수집 CLI 프로세스 간
 * 미시구조 일별 요약 전달을 위한 원자적 스풀 스냅샷 계약(`m2`).
 */
export interface MicrostructureSpoolSnapshotV1 {
  schemaVersion: 'microstructure-spool-v1';
  exportedAt: string;
  rows: MicrostructureDailySummary[];
}

/** 기본 미시구조 스풀 스냅샷 파일명 (운영 `workspace.sqlite`·`research.sqlite`와 물리 분리). */
export const DEFAULT_MICROSTRUCTURE_SPOOL_FILENAME = 'microstructure-daily-spool.json';
/** 미시구조 스풀 경로 오버라이드 환경변수 키. */
export const MICROSTRUCTURE_SPOOL_ENV_KEY = 'GON_MICROSTRUCTURE_SPOOL_PATH';

interface SymbolDayAccumulator {
  code: string;
  date: string;
  sessionOpenPrice: number | null;
  open30FirstPrice: number | null;
  open30LastPrice: number | null;
  open30TickCount: number;
  lastPrice: number | null;
  lastReportedVwap: number | null;
  sumPriceTimesVol: number;
  sumCntgVol: number;
  cttrSum: number;
  cttrCount: number;
  buyDrivenVol: number;
  sellDrivenVol: number;
  obiClose: number | null;
  tickCount: number;
  orderbookSampleCount: number;
}

const KRX_SYMBOL_RE = /^[0-9A-Z]{6}$/;
const YMD_COMPACT_RE = /^\d{8}$/;
const YMD_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const HMS_RE = /^\d{6}$/;
const HM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function isValidCalendarParts(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * `YYYYMMDD` 또는 `YYYY-MM-DD` 문자열을 검증하여 `YYYY-MM-DD` 형식으로 정규화한다.
 * @param raw 날짜 원시 문자열
 * @returns 유효한 `YYYY-MM-DD` 또는 `null`
 */
export function normalizeKstDateString(raw: string): string | null {
  const trimmed = raw.trim();
  if (YMD_COMPACT_RE.test(trimmed)) {
    const year = Number(trimmed.slice(0, 4));
    const month = Number(trimmed.slice(4, 6));
    const day = Number(trimmed.slice(6, 8));
    if (!isValidCalendarParts(year, month, day)) return null;
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  if (YMD_ISO_RE.test(trimmed)) {
    const year = Number(trimmed.slice(0, 4));
    const month = Number(trimmed.slice(5, 7));
    const day = Number(trimmed.slice(8, 10));
    if (!isValidCalendarParts(year, month, day)) return null;
    return trimmed;
  }
  return null;
}

/**
 * ISO 타임스탬프 또는 epoch ms를 한국 표준시(`Asia/Seoul`, UTC+09:00) 기준 `{ date, hms }`로 분해한다.
 * @param timestampOrEpochMs ISO 시각 문자열 또는 epoch 밀리초
 * @returns KST `{ date: 'YYYY-MM-DD', hms: 'HHMMSS' }` 또는 파싱 실패 시 `null`
 */
export function toKstDateTimeParts(
  timestampOrEpochMs: string | number,
): { date: string; hms: string } | null {
  const epochMs =
    typeof timestampOrEpochMs === 'number'
      ? timestampOrEpochMs
      : Date.parse(timestampOrEpochMs);
  if (!Number.isFinite(epochMs)) return null;
  const kstIso = new Date(epochMs + 9 * 3_600_000).toISOString();
  const date = kstIso.slice(0, 10);
  const hms = kstIso.slice(11, 19).replaceAll(':', '');
  if (!normalizeKstDateString(date) || !isValidHms(hms)) return null;
  return { date, hms };
}

/**
 * ISO 타임스탬프 또는 epoch ms를 한국 표준시(`Asia/Seoul`, UTC+09:00) 기준 `YYYY-MM-DD`로 변환한다.
 * @param timestampOrEpochMs ISO 시각 문자열 또는 epoch 밀리초
 * @returns KST `YYYY-MM-DD` 또는 파싱 실패 시 `null`
 */
export function toKstIsoDate(timestampOrEpochMs: string | number): string | null {
  return toKstDateTimeParts(timestampOrEpochMs)?.date ?? null;
}

/**
 * `FHKST01010200` 10호가 응답이 당일 KRX 정규장 세션(기본 `09:00~15:30 KST`, 수능일·연초 개장일 등
 * `shared/krx-calendar.ts` 확정 특별 세션 시각 반영) 내부에 속하는지 Fail-Closed로 검증한다(`m2`).
 * - 주말·공식 KRX 휴장일·달력 미검증 연도·필수 공지 누락 특수일은 모두 거부한다.
 * - 정규장 종료(`15:30:00 KST`, 특별 폐장일은 해당 폐장 시각) 이후나 개장 이전 호가 응답이
 *   당일 `obiClose`를 덮어쓰지 못하도록 원천 차단한다.
 */
export function checkKrxRegularOrderbookSession(params: {
  observedAt: string | number;
  explicitDate?: string;
  asprTime?: string | null;
  notice?: ExchangeNotice;
}): KrxOrderbookSessionCheckResult {
  const kst = toKstDateTimeParts(params.observedAt);
  if (!kst) {
    return { allowed: false, reason: 'invalid_observed_at' };
  }
  if (params.explicitDate !== undefined) {
    const normalizedExplicit = normalizeKstDateString(params.explicitDate);
    if (!normalizedExplicit || normalizedExplicit !== kst.date) {
      return { allowed: false, reason: 'explicit_date_mismatch' };
    }
  }
  const confirmedHours = resolveConfirmedKrxHours(kst.date, params.notice);
  if (!confirmedHours) {
    return { allowed: false, reason: 'non_trading_day_or_unconfirmed_session' };
  }
  const openHms = `${confirmedHours.open.replace(':', '')}00`;
  const closeHms = `${confirmedHours.close.replace(':', '')}00`;
  if (kst.hms < openHms || kst.hms > closeHms) {
    return { allowed: false, reason: 'outside_regular_session_hours' };
  }
  if (params.asprTime !== undefined && params.asprTime !== null) {
    const trimmedAspr = params.asprTime.trim();
    if (trimmedAspr !== '') {
      if (!isValidHms(trimmedAspr)) {
        return { allowed: false, reason: 'invalid_aspr_time' };
      }
      if (trimmedAspr < openHms || trimmedAspr > closeHms) {
        return { allowed: false, reason: 'aspr_time_outside_regular_session' };
      }
    }
  }
  return {
    allowed: true,
    date: kst.date,
    kstHms: kst.hms,
    openHms,
    closeHms,
  };
}

function isValidHms(hms: string): boolean {
  if (!HMS_RE.test(hms)) return false;
  const hh = Number(hms.slice(0, 2));
  const mm = Number(hms.slice(2, 4));
  const ss = Number(hms.slice(4, 6));
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59;
}

function parseNonNegativeSafeInt(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

function parseNonNegativeFloat(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function parsePositiveFloat(raw: string | undefined): number | null {
  const value = parseNonNegativeFloat(raw);
  return value !== null && value > 0 ? value : null;
}

function parseTradeSide(raw: string | undefined): H0stcnt0TradeSide {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed === '1') return 'buy';
  if (trimmed === '5') return 'sell';
  if (trimmed === '3') return 'auction';
  return 'unknown';
}

function computeOpen30WindowBounds(sessionOpenHm: string): { startHms: string; endHms: string } {
  const match = HM_RE.exec(sessionOpenHm.trim());
  const openHour = match ? Number(match[1]) : 9;
  const openMinute = match ? Number(match[2]) : 0;
  const startTotalMinutes = openHour * 60 + openMinute;
  const endTotalMinutes = Math.min(23 * 60 + 59, startTotalMinutes + 30);
  const endHour = Math.floor(endTotalMinutes / 60);
  const endMinute = endTotalMinutes % 60;
  const startHms = `${String(openHour).padStart(2, '0')}${String(openMinute).padStart(2, '0')}00`;
  const endHms = `${String(endHour).padStart(2, '0')}${String(endMinute).padStart(2, '0')}00`;
  return { startHms, endHms };
}

/**
 * KIS `H0STCNT0` 실시간 체결 47개 필드 배열에서 핵심 5개 필드와 미시구조 필드를 안전하게 파싱한다.
 * - 필드 폭이 47이 아니거나 필수 식별자(`code`, `bsopDate`, `cntgHour`, `price`, `acmlVol`)가 유효하지 않으면 예외 없이 `null`을 반환한다.
 * - 미시구조 보조 필드(`cntgVol`, `cttr`, `side`, `reportedVwap`, `sessionOpenPrice`)가 결측·비표준이어도 Fail-Safe 정규화한다.
 * @param row `^` 분할된 47개 문자열 슬라이스
 * @returns 정규화된 체결 틱 DTO 또는 `null`
 */
export function parseH0stcnt0MicrostructureTick(
  row: readonly string[],
): ParsedH0stcnt0MicrostructureTick | null {
  if (!Array.isArray(row) || row.length !== H0STCNT0_FIELD_COUNT) {
    return null;
  }
  const code = (row[H0STCNT0_INDEX.CODE] ?? '').trim();
  const cntgHour = (row[H0STCNT0_INDEX.CNTG_HOUR] ?? '').trim();
  const bsopDate = (row[H0STCNT0_INDEX.BSOP_DATE] ?? '').trim();
  if (!KRX_SYMBOL_RE.test(code) || !isValidHms(cntgHour)) {
    return null;
  }
  const date = normalizeKstDateString(bsopDate);
  if (!date) return null;

  const price = parseNonNegativeSafeInt(row[H0STCNT0_INDEX.PRICE]);
  const acmlVol = parseNonNegativeSafeInt(row[H0STCNT0_INDEX.ACML_VOL]);
  if (price === null || price <= 0 || acmlVol === null) {
    return null;
  }

  const cntgVol = parseNonNegativeSafeInt(row[H0STCNT0_INDEX.CNTG_VOL]);
  const side = parseTradeSide(row[H0STCNT0_INDEX.CCLD_DVSN]);
  const cttr = parseNonNegativeFloat(row[H0STCNT0_INDEX.CTTR]);

  return {
    code,
    date,
    bsopDate,
    cntgHour,
    price,
    acmlVol,
    cntgVol,
    cttr,
    side,
    isBuyDriven: side === 'buy',
    isSellDriven: side === 'sell',
    reportedVwap: parsePositiveFloat(row[H0STCNT0_INDEX.REPORTED_VWAP]),
    sessionOpenPrice: parsePositiveFloat(row[H0STCNT0_INDEX.OPEN_PRICE]),
    halted: (row[H0STCNT0_INDEX.TRHT_YN] ?? '').trim() === 'Y',
  };
}

/**
 * 10호가 총매수잔량(`bidQty`)과 총매도잔량(`askQty`)으로부터 호가 불균형(Order Book Imbalance)을 계산한다.
 * - 공식: `OBI = (bidQty - askQty) / (bidQty + askQty)` (치역 `[-1, 1]`)
 * - `bidQty + askQty === 0`이거나 음수·비유한 입력이면 `0/0` NaN 방지를 위해 `null`을 반환한다.
 * @param bidQty 10호가 총매수잔량
 * @param askQty 10호가 총매도잔량
 * @returns `[-1, 1]` 범위 OBI 또는 `null`
 */
export function computeOrderbookImbalance(bidQty: number, askQty: number): number | null {
  if (!Number.isFinite(bidQty) || !Number.isFinite(askQty) || bidQty < 0 || askQty < 0) {
    return null;
  }
  const total = bidQty + askQty;
  if (total <= 0) {
    return null;
  }
  return (bidQty - askQty) / total;
}

/**
 * `FHKST01010200` (`KisOrderbook`) 스냅샷으로부터 10호가 불균형(OBI)을 계산한다.
 * @param orderbook 10호가 응답 객체
 * @returns `[-1, 1]` 범위 OBI 또는 `null`
 */
export function computeKisOrderbookImbalance(
  orderbook: Pick<KisOrderbook, 'totalBidQty' | 'totalAskQty'>,
): number | null {
  return computeOrderbookImbalance(orderbook.totalBidQty, orderbook.totalAskQty);
}

/**
 * 실시간 체결(`H0STCNT0`)과 10호가(`FHKST01010200`) 스트림을 O(1) 메모리로 누적하여
 * 종목별·거래일별 장후 미시구조 요약을 산출하는 유한 상태 집계기.
 */
export class MicrostructureAggregator {
  private readonly maxSymbolsPerDay: number;
  private readonly maxRetainedDays: number;
  private readonly defaultSessionOpenHm: string;
  private readonly days = new Map<string, Map<string, SymbolDayAccumulator>>();

  constructor(options: MicrostructureAggregatorOptions = {}) {
    this.maxSymbolsPerDay =
      typeof options.maxSymbolsPerDay === 'number' &&
      Number.isFinite(options.maxSymbolsPerDay) &&
      options.maxSymbolsPerDay >= 1
        ? Math.floor(options.maxSymbolsPerDay)
        : DEFAULT_MAX_MICROSTRUCTURE_SYMBOLS_PER_DAY;
    this.maxRetainedDays =
      typeof options.maxRetainedDays === 'number' &&
      Number.isFinite(options.maxRetainedDays) &&
      options.maxRetainedDays >= 1
        ? Math.floor(options.maxRetainedDays)
        : DEFAULT_MAX_MICROSTRUCTURE_RETAINED_DAYS;
    this.defaultSessionOpenHm =
      typeof options.defaultSessionOpenHm === 'string' && HM_RE.test(options.defaultSessionOpenHm.trim())
        ? options.defaultSessionOpenHm.trim()
        : '09:00';
  }

  /**
   * 원시 `H0STCNT0` 47필드 배열을 파싱하여 일별 요약 상태에 누적한다.
   * 모든 내부 예외는 삼켜서 호출자(WS 콜백)로 절대 전파하지 않는다.
   * @param row `H0STCNT0` 47개 문자열 배열
   * @param sessionOpenHm 당일 개장 시각 (`HH:MM`, 미지정 시 기본 `'09:00'`)
   */
  recordRawH0stcnt0Row(row: readonly string[], sessionOpenHm?: string): void {
    try {
      const parsed = parseH0stcnt0MicrostructureTick(row);
      if (!parsed) return;
      this.recordTickInternal(parsed, sessionOpenHm);
    } catch {
      // 라이브 WS·주문 경로 보호를 위해 집계 예외 완전 격리
    }
  }

  /**
   * 정규화된 `ParsedH0stcnt0MicrostructureTick`을 일별 요약 상태에 누적한다.
   * @param tick 파싱된 체결 틱
   * @param sessionOpenHm 당일 개장 시각 (`HH:MM`, 미지정 시 기본 `'09:00'`)
   */
  recordTick(tick: ParsedH0stcnt0MicrostructureTick, sessionOpenHm?: string): void {
    try {
      this.recordTickInternal(tick, sessionOpenHm);
    } catch {
      // 라이브 WS·주문 경로 보호를 위해 집계 예외 완전 격리
    }
  }

  /**
   * `FHKST01010200` 10호가 스냅샷으로부터 OBI를 계산해 해당 종목·거래일의 `obiClose`를 갱신한다.
   * - Fail-Closed 세션 가드(`m2`): 주말·KRX 공식 휴장일·정규장 개장 전·정규장 종료(`15:30 KST`, 특별 개장/폐장일은
   *   `shared/krx-calendar.ts` 확정 세션 시각) 이후에 수신된 호가 스냅샷은 무시하여 당일 `obiClose` 오염을 차단한다.
   * - 잔량 합이 0인 장중 빈 호가창(`OBI = null`)은 샘플 카운트만 올리고 직전 유효 장중 `obiClose`를 덮어쓰지 않는다.
   * @param sample 10호가 스냅샷 (`KisOrderbook` 호환)
   * @param explicitDate 명시 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`, 생략 시 `observedAt` KST 날짜 사용)
   * @param notice KRX 특별 개장/폐장 세션 공지 (선택)
   */
  recordOrderbook(
    sample: OrderbookImbalanceSample,
    explicitDate?: string,
    notice?: ExchangeNotice,
  ): void {
    try {
      if (!sample || typeof sample.code !== 'string') return;
      const code = sample.code.trim();
      if (!KRX_SYMBOL_RE.test(code)) return;
      const session = checkKrxRegularOrderbookSession({
        observedAt: sample.observedAt,
        explicitDate,
        asprTime: sample.asprTime,
        notice,
      });
      if (!session.allowed) return;

      const acc = this.getOrCreateAccumulator(session.date, code);
      if (!acc) return;

      acc.orderbookSampleCount += 1;
      const obi = computeOrderbookImbalance(sample.totalBidQty, sample.totalAskQty);
      if (obi !== null) {
        acc.obiClose = obi;
      }
    } catch {
      // 호가 조회·주문 프리플라이트 경로 보호를 위해 예외 완전 격리
    }
  }

  /**
   * 누적된 장후 미시구조 요약 스냅샷을 비파괴 조회한다.
   * 기본값으로 실제 체결이 발생한(`tickCount > 0`) 레코드만 반환해 무체결 호가 조회 종목의 오염을 차단한다(`m2`).
   * @param date 특정 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`; 생략 시 보관 중인 전체 거래일 반환)
   * @param options 조회 옵션 (`includeZeroTick: true` 시 `tickCount === 0` 포함)
   * @returns `(date ASC, code ASC)` 정렬된 요약 배열
   */
  getDailySummaries(
    date?: string,
    options?: MicrostructureSummaryQueryOptions,
  ): MicrostructureDailySummary[] {
    const includeZeroTick = options?.includeZeroTick === true;
    const keepRow = (row: MicrostructureDailySummary): boolean =>
      includeZeroTick || row.tickCount > 0;

    if (date !== undefined) {
      const normalized = normalizeKstDateString(date);
      if (!normalized) return [];
      const dayMap = this.days.get(normalized);
      if (!dayMap) return [];
      return [...dayMap.values()]
        .map(toSummaryDto)
        .filter(keepRow)
        .sort((a, b) => a.code.localeCompare(b.code));
    }

    const sortedDates = [...this.days.keys()].sort();
    const out: MicrostructureDailySummary[] = [];
    for (const d of sortedDates) {
      const dayMap = this.days.get(d);
      if (!dayMap) continue;
      const rows = [...dayMap.values()]
        .map(toSummaryDto)
        .filter(keepRow)
        .sort((a, b) => a.code.localeCompare(b.code));
      out.push(...rows);
    }
    return out;
  }

  /**
   * 누적된 장후 미시구조 요약 스냅샷을 반환함과 동시에 해당 상태를 메모리에서 비운다(PR-0B2 일괄 수거용).
   * 기본값으로 `tickCount > 0`인 유효 체결 종목만 반환하되, 메모리 정리는 무체결 누적 슬롯까지 일괄 비운다(`m2`).
   * @param date 특정 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`; 생략 시 전체 거래일 반환 후 초기화)
   * @param options 수거 옵션 (`includeZeroTick: true` 시 `tickCount === 0` 포함)
   * @returns `(date ASC, code ASC)` 정렬된 요약 배열
   */
  drainDailySummaries(
    date?: string,
    options?: MicrostructureSummaryQueryOptions,
  ): MicrostructureDailySummary[] {
    const snapshot = this.getDailySummaries(date, options);
    this.clear(date);
    return snapshot;
  }

  /** 현재 메모리에 보관 중인 거래일(`YYYY-MM-DD`) 오름차순 목록을 반환한다. */
  getTrackedDates(): string[] {
    return [...this.days.keys()].sort();
  }

  /**
   * 특정 거래일 또는 전체 집계 상태를 초기화한다.
   * @param date 초기화할 거래일 (생략 시 전체 초기화)
   */
  clear(date?: string): void {
    try {
      if (date === undefined) {
        this.days.clear();
        return;
      }
      const normalized = normalizeKstDateString(date);
      if (normalized) {
        this.days.delete(normalized);
      }
    } catch {
      // 예외 격리
    }
  }

  private recordTickInternal(tick: ParsedH0stcnt0MicrostructureTick, sessionOpenHm?: string): void {
    if (tick.halted) return;
    if (!KRX_SYMBOL_RE.test(tick.code)) return;
    const date = normalizeKstDateString(tick.date);
    if (!date || !isValidHms(tick.cntgHour)) return;
    if (!Number.isFinite(tick.price) || tick.price <= 0) return;

    const acc = this.getOrCreateAccumulator(date, tick.code);
    if (!acc) return;

    acc.tickCount += 1;
    acc.lastPrice = tick.price;
    if (tick.reportedVwap !== null && tick.reportedVwap > 0) {
      acc.lastReportedVwap = tick.reportedVwap;
    }
    if (tick.sessionOpenPrice !== null && tick.sessionOpenPrice > 0 && acc.sessionOpenPrice === null) {
      acc.sessionOpenPrice = tick.sessionOpenPrice;
    }

    const { startHms, endHms } = computeOpen30WindowBounds(sessionOpenHm ?? this.defaultSessionOpenHm);
    if (tick.cntgHour >= startHms && tick.cntgHour <= endHms) {
      if (acc.open30FirstPrice === null) {
        acc.open30FirstPrice = tick.price;
      }
      acc.open30LastPrice = tick.price;
      acc.open30TickCount += 1;
    }

    if (tick.cntgVol !== null && tick.cntgVol > 0) {
      acc.sumPriceTimesVol += tick.price * tick.cntgVol;
      acc.sumCntgVol += tick.cntgVol;
      if (tick.side === 'buy') {
        acc.buyDrivenVol += tick.cntgVol;
      } else if (tick.side === 'sell') {
        acc.sellDrivenVol += tick.cntgVol;
      }
    }

    if (tick.cttr !== null && Number.isFinite(tick.cttr) && tick.cttr >= 0) {
      acc.cttrSum += tick.cttr;
      acc.cttrCount += 1;
    }
  }

  private getOrCreateAccumulator(date: string, code: string): SymbolDayAccumulator | null {
    let dayMap = this.days.get(date);
    if (!dayMap) {
      dayMap = new Map<string, SymbolDayAccumulator>();
      this.days.set(date, dayMap);
      this.enforceDayRetentionCap();
      // 방금 추가한 과거 날짜가 retention 상한에 의해 즉시 퇴거된 경우 기록하지 않는다.
      if (!this.days.has(date)) return null;
    }
    let acc = dayMap.get(code);
    if (!acc) {
      if (dayMap.size >= this.maxSymbolsPerDay) {
        return null;
      }
      acc = {
        code,
        date,
        sessionOpenPrice: null,
        open30FirstPrice: null,
        open30LastPrice: null,
        open30TickCount: 0,
        lastPrice: null,
        lastReportedVwap: null,
        sumPriceTimesVol: 0,
        sumCntgVol: 0,
        cttrSum: 0,
        cttrCount: 0,
        buyDrivenVol: 0,
        sellDrivenVol: 0,
        obiClose: null,
        tickCount: 0,
        orderbookSampleCount: 0,
      };
      dayMap.set(code, acc);
    }
    return acc;
  }

  private enforceDayRetentionCap(): void {
    while (this.days.size > this.maxRetainedDays) {
      const oldest = [...this.days.keys()].sort()[0];
      if (!oldest) break;
      this.days.delete(oldest);
    }
  }
}

function toSummaryDto(acc: SymbolDayAccumulator): MicrostructureDailySummary {
  let open30Ret: number | null = null;
  if (acc.open30TickCount > 0 && acc.open30LastPrice !== null) {
    const baseOpen = acc.sessionOpenPrice ?? acc.open30FirstPrice;
    if (baseOpen !== null && baseOpen > 0) {
      open30Ret = (acc.open30LastPrice - baseOpen) / baseOpen;
    }
  }

  let vwapDev: number | null = null;
  if (acc.lastPrice !== null && acc.lastPrice > 0) {
    const vwap =
      acc.sumCntgVol > 0
        ? acc.sumPriceTimesVol / acc.sumCntgVol
        : acc.lastReportedVwap;
    if (vwap !== null && Number.isFinite(vwap) && vwap > 0) {
      vwapDev = (acc.lastPrice - vwap) / vwap;
    }
  }

  const cttrMean = acc.cttrCount > 0 ? acc.cttrSum / acc.cttrCount : null;
  const classifiedVol = acc.buyDrivenVol + acc.sellDrivenVol;
  const buyVolumeRatio = classifiedVol > 0 ? acc.buyDrivenVol / classifiedVol : null;

  return {
    code: acc.code,
    date: acc.date,
    open30Ret,
    vwapDev,
    cttrMean,
    obiClose: acc.obiClose,
    buyVolumeRatio,
    tickCount: acc.tickCount,
    orderbookSampleCount: acc.orderbookSampleCount,
  };
}

/**
 * 프로세스 내 기본 공유 미시구조 집계기 인스턴스 (`Realtime`·`KisClient` 기본 연동).
 *
 * ### 단일 프로세스 메모리 경계 및 PIT 웨어하우스 수거 계약 (`m2`)
 * - `sharedMicrostructureAggregator`는 실행 중인 Node.js 프로세스(예: 상시 운영 `gon-stock03.service`)의
 *   V8 힙 메모리에만 존재하며, 별도 프로세스로 기동되는 수집 CLI(`scripts/collect-alpha-warehouse.ts`)와
 *   메모리를 직접 공유하지 않는다.
 * - 따라서 `pit_microstructure_daily` 적재는 아래 2가지 명시적 경로로 수행한다:
 *   1. **인프로세스 직접 수거 훅**: 라이브 서버 내부 장후 작업에서 `flushMicrostructureSummariesToSink` 또는
 *      `exportMicrostructureSpoolSnapshot`을 호출해 `tickCount > 0` 요약을 원자적 스풀 JSON 파일
 *      (`~/.local/share/gon-stock03/data/microstructure-daily-spool.json`) 또는 `AlphaWarehouseStore`로 내보낸다.
 *   2. **외부 CLI 스풀 수거**: `scripts/collect-alpha-warehouse.ts --sources microstructure` 실행 시
 *      현재 프로세스의 `sharedMicrostructureAggregator`(`tickCount > 0`)와 디스크 스풀 스냅샷 파일을 함께 읽어
 *      `alpha-warehouse.sqlite`에 멱등 업서트한다(스풀이 아직 없으면 가짜 데이터를 생성하지 않고 `0건`으로 정직 기록).
 */
export const sharedMicrostructureAggregator = new MicrostructureAggregator();

/**
 * 기본 공유 집계기에서 종목별·거래일별 장후 미시구조 요약을 비파괴 조회한다(`tickCount > 0` 기본 필터).
 * @param date 조회 대상 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`, 생략 시 전체)
 * @param options 조회 옵션 (`includeZeroTick` 등)
 */
export function getDailySummaries(
  date?: string,
  options?: MicrostructureSummaryQueryOptions,
): MicrostructureDailySummary[] {
  return sharedMicrostructureAggregator.getDailySummaries(date, options);
}

/**
 * 기본 공유 집계기에서 종목별·거래일별 장후 미시구조 요약을 수거(`tickCount > 0` 기본 필터)하고 해당 메모리를 초기화한다.
 * @param date 수거 대상 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`, 생략 시 전체)
 * @param options 수거 옵션 (`includeZeroTick` 등)
 */
export function drainDailySummaries(
  date?: string,
  options?: MicrostructureSummaryQueryOptions,
): MicrostructureDailySummary[] {
  return sharedMicrostructureAggregator.drainDailySummaries(date, options);
}

/**
 * 기본 공유 집계기에 `FHKST01010200` 10호가 스냅샷을 기록한다.
 * @param sample 10호가 응답 객체
 * @param explicitDate 명시 거래일 (선택)
 * @param notice KRX 특별 세션 공지 (선택)
 */
export function recordOrderbookSnapshot(
  sample: OrderbookImbalanceSample,
  explicitDate?: string,
  notice?: ExchangeNotice,
): void {
  sharedMicrostructureAggregator.recordOrderbook(sample, explicitDate, notice);
}

/**
 * 기본 공유 집계기의 상태를 초기화한다.
 * @param date 초기화할 거래일 (생략 시 전체)
 */
export function resetDailySummaries(date?: string): void {
  sharedMicrostructureAggregator.clear(date);
}

/**
 * 미시구조 스풀 스냅샷 파일 경로를 해석한다.
 * 운영 `workspace.sqlite`·`research.sqlite`·`account-leases.sqlite` 파일명은 안전을 위해 즉시 거부한다.
 */
export function resolveMicrostructureSpoolPath(options?: {
  spoolPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
}): string {
  const explicit = options?.spoolPath?.trim();
  const fromEnv = options?.env?.[MICROSTRUCTURE_SPOOL_ENV_KEY]?.trim();
  const baseHome = options?.homeDir?.trim() || os.homedir();
  const resolved = path.resolve(
    explicit ||
      fromEnv ||
      path.join(baseHome, '.local', 'share', 'gon-stock03', 'data', DEFAULT_MICROSTRUCTURE_SPOOL_FILENAME),
  );
  const base = path.basename(resolved).toLowerCase();
  if (
    base === 'workspace.sqlite' ||
    base === 'research.sqlite' ||
    base === 'account-leases.sqlite' ||
    base.endsWith('.sqlite')
  ) {
    throw new Error(`미시구조 스풀 경로로 SQLite DB 파일('${base}')을 지정할 수 없습니다.`);
  }
  return resolved;
}

/**
 * 인프로세스 집계기의 유효 요약(`tickCount > 0`)을 외부 싱크 콜백(예: `AlphaWarehouseStore.upsertMicrostructureDaily`)으로 전달한다.
 * - `drain: true` 지정 시 반드시 `sink(rows)` 호출이 예외 없이 성공한 이후에만 인메모리 상태를 비워 데이터 유실을 방지한다(`Minor 1`).
 */
export function flushMicrostructureSummariesToSink(
  sink: (rows: MicrostructureDailySummary[]) => void,
  options?: {
    date?: string;
    drain?: boolean;
    aggregator?: MicrostructureAggregator;
  },
): MicrostructureDailySummary[] {
  const agg = options?.aggregator ?? sharedMicrostructureAggregator;
  const rows = agg.getDailySummaries(options?.date);
  if (rows.length > 0) {
    sink(rows);
  }
  if (options?.drain === true) {
    agg.clear(options?.date);
  }
  return rows;
}

/**
 * 디스크에 내보내진 미시구조 스풀 스냅샷 JSON 파일을 읽어 `tickCount > 0` 레코드 배열을 반환한다.
 * 파일이 존재하지 않으면 빈 배열을 반환하며, 심볼릭 링크는 보안상 거부한다.
 * 동일 `(date, code)` 중복 레코드가 존재하면 `tickCount`가 더 큰(더 완전한) 집계를 유지한다(`Minor 2`).
 */
export function readMicrostructureSpoolSnapshot(options?: {
  spoolPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  fromDate?: string;
  toDate?: string;
}): MicrostructureDailySummary[] {
  const targetPath = resolveMicrostructureSpoolPath({
    spoolPath: options?.spoolPath,
    env: options?.env,
  });
  if (!existsSync(targetPath)) return [];
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`미시구조 스풀 경로('${targetPath}')는 일반 파일이어야 합니다.`);
  }
  const parsed = JSON.parse(readFileSync(targetPath, 'utf8')) as Partial<MicrostructureSpoolSnapshotV1>;
  if (parsed.schemaVersion !== 'microstructure-spool-v1' || !Array.isArray(parsed.rows)) {
    throw new Error(`미시구조 스풀 스키마 버전이 유효하지 않습니다('${targetPath}').`);
  }
  const normFrom = options?.fromDate ? normalizeKstDateString(options.fromDate) : null;
  const normTo = options?.toDate ? normalizeKstDateString(options.toDate) : null;
  const byKey = new Map<string, MicrostructureDailySummary>();
  for (const r of parsed.rows) {
    if (!r || typeof r.code !== 'string' || typeof r.date !== 'string') continue;
    const code = r.code.trim();
    const date = normalizeKstDateString(r.date);
    if (!KRX_SYMBOL_RE.test(code) || !date) continue;
    if (!Number.isInteger(r.tickCount) || r.tickCount <= 0) continue;
    if (normFrom && date < normFrom) continue;
    if (normTo && date > normTo) continue;
    const key = `${date}:${code}`;
    const prev = byKey.get(key);
    if (prev && prev.tickCount > r.tickCount) continue;
    byKey.set(key, {
      code,
      date,
      open30Ret: typeof r.open30Ret === 'number' && Number.isFinite(r.open30Ret) ? r.open30Ret : null,
      vwapDev: typeof r.vwapDev === 'number' && Number.isFinite(r.vwapDev) ? r.vwapDev : null,
      cttrMean: typeof r.cttrMean === 'number' && Number.isFinite(r.cttrMean) ? r.cttrMean : null,
      obiClose: typeof r.obiClose === 'number' && Number.isFinite(r.obiClose) ? r.obiClose : null,
      buyVolumeRatio:
        typeof r.buyVolumeRatio === 'number' && Number.isFinite(r.buyVolumeRatio)
          ? r.buyVolumeRatio
          : null,
      tickCount: r.tickCount,
      orderbookSampleCount:
        typeof r.orderbookSampleCount === 'number' &&
        Number.isInteger(r.orderbookSampleCount) &&
        r.orderbookSampleCount >= 0
          ? r.orderbookSampleCount
          : 0,
    });
  }
  return [...byKey.values()].sort((a, b) =>
    a.date === b.date ? a.code.localeCompare(b.code) : a.date.localeCompare(b.date),
  );
}

/**
 * 라이브 서버의 인프로세스 `MicrostructureAggregator` 요약(`tickCount > 0`)을 원자적 디스크 스풀 JSON으로 내보낸다.
 * - 내구성 보장(`Minor 1`): 비파괴 `getDailySummaries`로 먼저 읽고 임시 파일 `write` + `fsyncSync` + `renameSync`가
 *   모두 성공한 뒤에만 `drain: true` 시 인메모리 `clear`를 수행한다(디스크 쓰기 실패 시 메모리 요약 100% 보존).
 * - 기존 스풀 JSON이 손상된 경우 `.corrupt-*` 백업으로 격리 후 신규 집계를 안전하게 기록한다.
 * - 단조 병합(`Minor 2`): 동일 `(date, code)`에 대해 기존 스풀의 `tickCount`가 더 크면 기존 종일 집계를 유지하여
 *   재기동 직후 부분 집계가 종일 집계를 덮어쓰지 못하게 보호한다.
 */
export function exportMicrostructureSpoolSnapshot(options?: {
  date?: string;
  drain?: boolean;
  spoolPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  aggregator?: MicrostructureAggregator;
  nowIso?: string;
}): {
  spoolPath: string;
  exportedCount: number;
  totalSpooledCount: number;
  quarantinedCorruptPath: string | null;
} {
  const targetPath = resolveMicrostructureSpoolPath({
    spoolPath: options?.spoolPath,
    env: options?.env,
  });
  const agg = options?.aggregator ?? sharedMicrostructureAggregator;
  // 쓰기·fsync·rename 완료 전까지 절대 drain(clear)하지 않는다.
  const freshRows = agg.getDailySummaries(options?.date);

  const merged = new Map<string, MicrostructureDailySummary>();
  let quarantinedCorruptPath: string | null = null;
  if (existsSync(targetPath)) {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`미시구조 스풀 경로('${targetPath}')는 일반 파일이어야 합니다.`);
    }
    try {
      for (const existing of readMicrostructureSpoolSnapshot({ spoolPath: targetPath })) {
        merged.set(`${existing.date}:${existing.code}`, existing);
      }
    } catch {
      const quarantine = `${targetPath}.corrupt-${randomUUID().slice(0, 8)}`;
      renameSync(targetPath, quarantine);
      quarantinedCorruptPath = quarantine;
    }
  }

  for (const row of freshRows) {
    if (row.tickCount > 0) {
      const key = `${row.date}:${row.code}`;
      const prev = merged.get(key);
      if (!prev || row.tickCount >= prev.tickCount) {
        merged.set(key, row);
      }
    }
  }

  const parentDir = path.dirname(targetPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  const sortedRows = [...merged.values()].sort((a, b) =>
    a.date === b.date ? a.code.localeCompare(b.code) : a.date.localeCompare(b.date),
  );
  const payload: MicrostructureSpoolSnapshotV1 = {
    schemaVersion: 'microstructure-spool-v1',
    exportedAt: options?.nowIso ?? new Date().toISOString(),
    rows: sortedRows,
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    writeFileSync(fd, serialized, { encoding: 'utf8' });
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore tmp cleanup failure
    }
    throw err;
  }

  if (options?.drain === true) {
    agg.clear(options?.date);
  }

  return {
    spoolPath: targetPath,
    exportedCount: freshRows.length,
    totalSpooledCount: sortedRows.length,
    quarantinedCorruptPath,
  };
}
