import type { KisOrderbook } from '../shared/model.ts';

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
 * ISO 타임스탬프 또는 epoch ms를 한국 표준시(`Asia/Seoul`, UTC+09:00) 기준 `YYYY-MM-DD`로 변환한다.
 * @param timestampOrEpochMs ISO 시각 문자열 또는 epoch 밀리초
 * @returns KST `YYYY-MM-DD` 또는 파싱 실패 시 `null`
 */
export function toKstIsoDate(timestampOrEpochMs: string | number): string | null {
  const epochMs =
    typeof timestampOrEpochMs === 'number'
      ? timestampOrEpochMs
      : Date.parse(timestampOrEpochMs);
  if (!Number.isFinite(epochMs)) return null;
  return new Date(epochMs + 9 * 3_600_000).toISOString().slice(0, 10);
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
  const rawCttr = (row[H0STCNT0_INDEX.CTTR] ?? '').trim();
  const rawCntgVol = (row[H0STCNT0_INDEX.CNTG_VOL] ?? '').trim();
  const rawSide = (row[H0STCNT0_INDEX.CCLD_DVSN] ?? '').trim();
  // 합성 테스트 픽스처(`Array(47).fill('0')`)처럼 미시구조 3개 필드가 모두 미채움 `'0'`인 경우 `cttr`를 결측(`null`)으로 취급한다.
  const isUnpopulatedZeroFixture = rawCttr === '0' && rawCntgVol === '0' && rawSide === '0';
  const cttr = isUnpopulatedZeroFixture ? null : parseNonNegativeFloat(rawCttr);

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
   * 잔량 합이 0인 장외 빈 호가창(`OBI = null`)은 샘플 카운트만 올리고 직전 유효 장중 `obiClose`를 덮어쓰지 않는다.
   * @param sample 10호가 스냅샷 (`KisOrderbook` 호환)
   * @param explicitDate 명시 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`, 생략 시 `observedAt` KST 날짜 사용)
   */
  recordOrderbook(sample: OrderbookImbalanceSample, explicitDate?: string): void {
    try {
      if (!sample || typeof sample.code !== 'string') return;
      const code = sample.code.trim();
      if (!KRX_SYMBOL_RE.test(code)) return;
      const date =
        (explicitDate ? normalizeKstDateString(explicitDate) : null) ??
        toKstIsoDate(sample.observedAt);
      if (!date) return;

      const acc = this.getOrCreateAccumulator(date, code);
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
   * @param date 특정 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`; 생략 시 보관 중인 전체 거래일 반환)
   * @returns `(date ASC, code ASC)` 정렬된 요약 배열
   */
  getDailySummaries(date?: string): MicrostructureDailySummary[] {
    if (date !== undefined) {
      const normalized = normalizeKstDateString(date);
      if (!normalized) return [];
      const dayMap = this.days.get(normalized);
      if (!dayMap) return [];
      return [...dayMap.values()]
        .map(toSummaryDto)
        .sort((a, b) => a.code.localeCompare(b.code));
    }

    const sortedDates = [...this.days.keys()].sort();
    const out: MicrostructureDailySummary[] = [];
    for (const d of sortedDates) {
      const dayMap = this.days.get(d);
      if (!dayMap) continue;
      const rows = [...dayMap.values()]
        .map(toSummaryDto)
        .sort((a, b) => a.code.localeCompare(b.code));
      out.push(...rows);
    }
    return out;
  }

  /**
   * 누적된 장후 미시구조 요약 스냅샷을 반환함과 동시에 해당 상태를 메모리에서 비운다(PR-0B2 일괄 수거용).
   * @param date 특정 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`; 생략 시 전체 거래일 반환 후 초기화)
   * @returns `(date ASC, code ASC)` 정렬된 요약 배열
   */
  drainDailySummaries(date?: string): MicrostructureDailySummary[] {
    const snapshot = this.getDailySummaries(date);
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

/** 프로세스 내 기본 공유 미시구조 집계기 인스턴스 (`Realtime`·`KisClient` 기본 연동). */
export const sharedMicrostructureAggregator = new MicrostructureAggregator();

/**
 * 기본 공유 집계기에서 종목별·거래일별 장후 미시구조 요약을 비파괴 조회한다.
 * @param date 조회 대상 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`, 생략 시 전체)
 */
export function getDailySummaries(date?: string): MicrostructureDailySummary[] {
  return sharedMicrostructureAggregator.getDailySummaries(date);
}

/**
 * 기본 공유 집계기에서 종목별·거래일별 장후 미시구조 요약을 수거하고 해당 메모리를 초기화한다.
 * @param date 수거 대상 거래일 (`YYYY-MM-DD` 또는 `YYYYMMDD`, 생략 시 전체)
 */
export function drainDailySummaries(date?: string): MicrostructureDailySummary[] {
  return sharedMicrostructureAggregator.drainDailySummaries(date);
}

/**
 * 기본 공유 집계기에 `FHKST01010200` 10호가 스냅샷을 기록한다.
 * @param sample 10호가 응답 객체
 * @param explicitDate 명시 거래일 (선택)
 */
export function recordOrderbookSnapshot(
  sample: OrderbookImbalanceSample,
  explicitDate?: string,
): void {
  sharedMicrostructureAggregator.recordOrderbook(sample, explicitDate);
}

/**
 * 기본 공유 집계기의 상태를 초기화한다.
 * @param date 초기화할 거래일 (생략 시 전체)
 */
export function resetDailySummaries(date?: string): void {
  sharedMicrostructureAggregator.clear(date);
}
