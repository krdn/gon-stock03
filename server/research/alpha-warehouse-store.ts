/**
 * AI Alpha Engine v1 — 물리 분리 Point-in-Time(PIT) 멀티모달 데이터 웨어하우스 스토어.
 *
 * ### 안전 및 물리 격리 불변식
 * - 상시 운영 DB(`workspace.sqlite`, `research.sqlite`, `account-leases.sqlite`, `kis-ipc.sqlite`)와
 *   완전히 분리된 전용 SQLite 파일(`alpha-warehouse.sqlite`) 또는 테스트용 `:memory:`/임시 경로만 연다.
 * - `tests/research-boundary.test.ts` AST 경계를 100% 준수하기 위해 외부 npm 패키지를 일절 사용하지 않고
 *   Node 24 내장 `node:sqlite`(`DatabaseSync`)·`node:crypto`·`node:fs`·`node:os`·`node:path`만 사용한다.
 * - 미래 데이터 누수(Look-Ahead Bias)를 쿼리 API 계층에서 원천 차단한다:
 *   1) `queryFundamentalsAsOf`: `filing_date < asOfDate` 엄격 강제 (`>=` 제외)
 *   2) `queryMacroAsOf`: `available_date <= asOfDate` 엄격 강제 (`DGS10` 최소 `T + 2` 영업일, 미국 지수/환율 최소 `T + 1`일)
 *   3) `queryEtfGraphAsOf`: `as_of_date <= asOfDate` 중 최신 스냅샷만 반환 (미래 스냅샷 소급 원천 금지)
 *   4) `queryMicrostructureAsOf`: `tick_count > 0` 및 `date BETWEEN fromDate AND toDate` 강제
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 기본 PIT 웨어하우스 SQLite 파일명. */
export const DEFAULT_ALPHA_WAREHOUSE_FILENAME = 'alpha-warehouse.sqlite';

/** PIT 웨어하우스 DB 경로 오버라이드용 환경변수 이름 (호출부 `env` 주입용). */
export const ALPHA_WAREHOUSE_DB_ENV_KEY = 'GON_ALPHA_WAREHOUSE_DB_PATH';

/** 절대 열거나 덮어쓸 수 없는 운영·연구·임대 SQLite 파일명 블랙리스트. */
const FORBIDDEN_OPERATIONAL_SQLITE_FILENAMES: ReadonlySet<string> = new Set([
  'workspace.sqlite',
  'workspace.sqlite-wal',
  'workspace.sqlite-shm',
  'workspace.sqlite-journal',
  'research.sqlite',
  'research.sqlite-wal',
  'research.sqlite-shm',
  'research.sqlite-journal',
  'account-leases.sqlite',
  'account-leases.sqlite-wal',
  'account-leases.sqlite-shm',
  'account-leases.sqlite-journal',
  'kis-ipc.sqlite',
  'kis-ipc.sqlite-wal',
  'kis-ipc.sqlite-shm',
  'kis-ipc.sqlite-journal',
]);

/** 듀얼 트랙 식별자 (`krx_stock_s`: 국내 보통주 + 상폐 복원, `krx_etf_e`: 연금/ISA 실물 1x ETF). */
export type AlphaWarehouseTrack = 'krx_stock_s' | 'krx_etf_e';

/** 수집기 소스 식별자. */
export type WarehouseCollectionSource =
  | 'universe'
  | 'bars'
  | 'flows'
  | 'fundamentals'
  | 'macro'
  | 'etf-graph'
  | 'microstructure';

/** 수집 실행 상태 코드. */
export type WarehouseCollectionStatus = 'ok' | 'partial' | 'skipped' | 'failed';

/**
 * 1. `pit_universe_membership` 레코드 타입.
 *
 * ### 생존 편향 및 필드 해석 주의사항 (`M4`)
 * - `marketCap`: 해당 분기 시작일 직전(`< quarterStart`) 시점의 Point-in-Time 시가총액이 실측 확보된 경우에만 기록하며,
 *   현재 마스터 스냅샷 시가총액을 과거 분기에 소급 복사하지 않는다(미확보 과거 분기는 `null` 고정).
 * - `isDelisted`: 현재 시점 기준 정적 상폐·흡수합병 여부 메타 플래그(통계·감사용)이며 미래 상폐 여부를 담고 있으므로
 *   과거 시점의 ML 예측 피처 입력으로 직접 사용해서는 안 된다.
 */
export interface PitUniverseMembershipRow {
  asOfQuarter: string;
  code: string;
  track: AlphaWarehouseTrack;
  adv20Krw: number | null;
  marketCap: number | null;
  isDelisted: boolean;
}

/** 2. `pit_daily_bars_dual` 레코드 타입 (`raw_*`는 원주가 단독 확보 불가 시 `null` 허용 — 합성 금지). */
export interface PitDailyBarDualRow {
  code: string;
  date: string;
  rawO: number | null;
  rawH: number | null;
  rawL: number | null;
  rawC: number | null;
  rawV: number | null;
  adjO: number;
  adjH: number;
  adjL: number;
  adjC: number;
  adjV: number;
  adjFactor: number | null;
  halted: boolean;
  source: string;
}

/** 3. `pit_investor_flows` 레코드 타입. */
export interface PitInvestorFlowRow {
  code: string;
  date: string;
  foreignNetKrw: number | null;
  instNetKrw: number | null;
  pensionNetKrw: number | null;
  retailNetKrw: number | null;
  programNetKrw: number | null;
  foreignExhaustPct: number | null;
  source: string;
}

/** 4. `pit_fundamentals` 레코드 타입 (`filing_date < asOfDate` 조인 전용). */
export interface PitFundamentalRow {
  code: string;
  filingDate: string;
  fiscalPeriod: string;
  per: number | null;
  pbr: number | null;
  roe: number | null;
  epsGrowth: number | null;
  revenueGrowth: number | null;
  source: string;
}

/** 5. `pit_macro_daily` 입력 레코드 타입 (`availableDate` 미지정 또는 낙관적 값 전달 시 자동 보수 정규화). */
export interface PitMacroDailyInputRow {
  date: string;
  availableDate?: string | null;
  seriesId: string;
  value: number;
  source: string;
}

/** 5. `pit_macro_daily` 저장·조회 레코드 타입. */
export interface PitMacroDailyRow {
  date: string;
  availableDate: string;
  seriesId: string;
  value: number;
  source: string;
}

/** 6. `pit_etf_graph` 레코드 타입. */
export interface PitEtfGraphRow {
  asOfDate: string;
  etfCode: string;
  constituentCode: string;
  weight: number;
  source: string;
}

/** 7. `pit_microstructure_daily` 레코드 타입. */
export interface PitMicrostructureDailyRow {
  code: string;
  date: string;
  open30Ret: number | null;
  vwapDev: number | null;
  cttrMean: number | null;
  obiClose: number | null;
  buyVolumeRatio: number | null;
  tickCount: number;
  orderbookSampleCount: number;
}

/** `warehouse_collection_runs` 메타 로그 입력 타입. */
export interface WarehouseCollectionRunInput {
  runId: string;
  sourceName: WarehouseCollectionSource;
  code?: string | null;
  fromDate?: string | null;
  toDate?: string | null;
  status: WarehouseCollectionStatus;
  rowsWritten: number;
  reason?: string | null;
  summaryJson?: string | null;
  startedAt: string;
  finishedAt: string;
}

/** `warehouse_collection_runs` 저장 레코드 타입. */
export interface WarehouseCollectionRunRecord extends WarehouseCollectionRunInput {
  id: number;
  code: string | null;
  fromDate: string | null;
  toDate: string | null;
  reason: string | null;
  summaryJson: string | null;
}

/** 단일 PIT 테이블 통계 요약. */
export interface WarehouseTableStat {
  rowCount: number;
  distinctKeys: number;
  minDateOrKey: string | null;
  maxDateOrKey: string | null;
}

/** `getWarehouseStats()` 전체 반환 계약. */
export interface AlphaWarehouseStats {
  dbPath: string;
  fileSizeBytes: number | null;
  datasetDigest: string;
  universe: {
    totalDistinctCodes: number;
    trackSDistinctCodes: number;
    trackEDistinctCodes: number;
    delistedDistinctCodes: number;
    quarters: string[];
  };
  tables: {
    pit_universe_membership: WarehouseTableStat;
    pit_daily_bars_dual: WarehouseTableStat;
    pit_investor_flows: WarehouseTableStat;
    pit_fundamentals: WarehouseTableStat;
    pit_macro_daily: WarehouseTableStat;
    pit_etf_graph: WarehouseTableStat;
    pit_microstructure_daily: WarehouseTableStat;
  };
  collectionRuns: {
    totalRuns: number;
    bySourceAndStatus: Array<{
      sourceName: string;
      status: string;
      count: number;
      rowsWrittenSum: number;
    }>;
    recentReasons: Array<{
      sourceName: string;
      status: string;
      reason: string;
      count: number;
    }>;
  };
}

/** `AlphaWarehouseStore` 생성자 옵션. */
export interface AlphaWarehouseStoreOptions {
  /** 명시적 SQLite 파일 경로 또는 `':memory:'`. */
  dbPath?: string;
  /** 호출부 환경변수 맵 (`GON_ALPHA_WAREHOUSE_DB_PATH` 조회용; `server/research` 경계 내 전역 `process` 미접근). */
  env?: Readonly<Record<string, string | undefined>>;
  /** 홈 디렉터리 오버라이드 (테스트용). */
  homeDir?: string;
  /** 읽기 전용 오픈 여부 (기본 `false`). */
  readOnly?: boolean;
}

const QUARTER_RE = /^\d{4}Q[1-4]$/;
const SYMBOL_RE = /^[0-9A-Z]{6}$/;
const SERIES_ID_RE = /^[A-Z0-9_]{2,32}$/;
const YMD_COMPACT_RE = /^\d{8}$/;
const YMD_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * `YYYY-MM-DD` 또는 `YYYYMMDD` 날짜 문자열을 검증해 정규화된 `YYYY-MM-DD`를 반환한다.
 * 유효하지 않은 날짜이면 즉시 예외를 던진다.
 */
export function normalizePitIsoDate(raw: string, fieldName = 'date'): string {
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName}: 문자열 날짜가 필요합니다.`);
  }
  const trimmed = raw.trim();
  if (YMD_COMPACT_RE.test(trimmed)) {
    const y = Number(trimmed.slice(0, 4));
    const m = Number(trimmed.slice(4, 6));
    const d = Number(trimmed.slice(6, 8));
    if (!isValidCalendarDate(y, m, d)) {
      throw new Error(`${fieldName}: 존재하지 않는 달력 날짜입니다('${raw}').`);
    }
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  if (YMD_ISO_RE.test(trimmed)) {
    const y = Number(trimmed.slice(0, 4));
    const m = Number(trimmed.slice(5, 7));
    const d = Number(trimmed.slice(8, 10));
    if (!isValidCalendarDate(y, m, d)) {
      throw new Error(`${fieldName}: 존재하지 않는 달력 날짜입니다('${raw}').`);
    }
    return trimmed;
  }
  throw new Error(`${fieldName}: YYYY-MM-DD 또는 YYYYMMDD 형식이어야 합니다('${raw}').`);
}

/** `YYYY-MM-DD` 기준 `deltaDays` 달력일을 더한 `YYYY-MM-DD`를 반환한다. */
export function addPitCalendarDays(isoDate: string, deltaDays: number): string {
  const norm = normalizePitIsoDate(isoDate, 'isoDate');
  const ms = Date.parse(`${norm}T00:00:00Z`) + Math.trunc(deltaDays) * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * `YYYY-MM-DD` 기준 `businessDays`(`>= 1`) 평일(월~금, 공휴일 미차감)을 더한 `YYYY-MM-DD`를 반환한다.
 */
export function addPitWeekdayBusinessDays(isoDate: string, businessDays: number): string {
  let cursor = normalizePitIsoDate(isoDate, 'isoDate');
  let remaining = Math.max(0, Math.trunc(businessDays));
  while (remaining > 0) {
    cursor = addPitCalendarDays(cursor, 1);
    const wd = new Date(`${cursor}T00:00:00Z`).getUTCDay();
    if (wd >= 1 && wd <= 5) {
      remaining -= 1;
    }
  }
  return cursor;
}

function nthWeekdayOfMonthUtc(year: number, month1Based: number, targetWeekday: number, nth: number): number {
  const firstWd = new Date(Date.UTC(year, month1Based - 1, 1)).getUTCDay();
  const offset = (targetWeekday - firstWd + 7) % 7;
  return 1 + offset + (nth - 1) * 7;
}

function lastWeekdayOfMonthUtc(year: number, month1Based: number, targetWeekday: number): number {
  const lastDate = new Date(Date.UTC(year, month1Based, 0));
  const lastDay = lastDate.getUTCDate();
  const lastWd = lastDate.getUTCDay();
  const offset = (lastWd - targetWeekday + 7) % 7;
  return lastDay - offset;
}

function addObservedFixedUsHoliday(set: Set<string>, year: number, month1Based: number, day: number): void {
  const dt = new Date(Date.UTC(year, month1Based - 1, day));
  const wd = dt.getUTCDay();
  let observedMs = dt.getTime();
  if (wd === 6) {
    observedMs -= 86_400_000; // 토요일 -> 직전 금요일 대체휴무
  } else if (wd === 0) {
    observedMs += 86_400_000; // 일요일 -> 익일 월요일 대체휴무
  }
  set.add(new Date(observedMs).toISOString().slice(0, 10));
}

const US_FEDERAL_HOLIDAY_CACHE = new Map<number, ReadonlySet<string>>();

function getUsFederalHolidaySet(year: number): ReadonlySet<string> {
  const cached = US_FEDERAL_HOLIDAY_CACHE.get(year);
  if (cached) return cached;
  const set = new Set<string>();
  const pad2 = (n: number) => String(n).padStart(2, '0');

  // 고정 공휴일 (토/일 대체휴무 규칙 포함; 다음 해 1월 1일이 토요일이면 당해 12월 31일 대체휴무 반영)
  addObservedFixedUsHoliday(set, year, 1, 1); // New Year's Day
  addObservedFixedUsHoliday(set, year + 1, 1, 1);
  if (year >= 2021) {
    addObservedFixedUsHoliday(set, year, 6, 19); // Juneteenth National Independence Day
  }
  addObservedFixedUsHoliday(set, year, 7, 4); // Independence Day
  addObservedFixedUsHoliday(set, year, 11, 11); // Veterans Day (Fed H.10/H.15 휴무)
  addObservedFixedUsHoliday(set, year, 12, 25); // Christmas Day

  // 이동 공휴일
  set.add(`${year}-01-${pad2(nthWeekdayOfMonthUtc(year, 1, 1, 3))}`); // MLK Jr. Day (1월 셋째 월)
  set.add(`${year}-02-${pad2(nthWeekdayOfMonthUtc(year, 2, 1, 3))}`); // Presidents' Day (2월 셋째 월)
  set.add(`${year}-05-${pad2(lastWeekdayOfMonthUtc(year, 5, 1))}`); // Memorial Day (5월 마지막 월)
  set.add(`${year}-09-${pad2(nthWeekdayOfMonthUtc(year, 9, 1, 1))}`); // Labor Day (9월 첫째 월)
  set.add(`${year}-10-${pad2(nthWeekdayOfMonthUtc(year, 10, 1, 2))}`); // Columbus Day (10월 둘째 월, Fed 휴무)
  set.add(`${year}-11-${pad2(nthWeekdayOfMonthUtc(year, 11, 4, 4))}`); // Thanksgiving Day (11월 넷째 목)

  US_FEDERAL_HOLIDAY_CACHE.set(year, set);
  return set;
}

/**
 * 지정 일자(`YYYY-MM-DD`)가 미국 연방준비제도(Federal Reserve Board H.10 / H.15 공표 기준) 영업일인지 판정한다.
 */
export function isUsFederalBusinessDay(isoDate: string): boolean {
  const norm = normalizePitIsoDate(isoDate, 'isoDate');
  const wd = new Date(`${norm}T00:00:00Z`).getUTCDay();
  if (wd === 0 || wd === 6) return false;
  const year = Number(norm.slice(0, 4));
  return !getUsFederalHolidaySet(year).has(norm);
}

/**
 * `YYYY-MM-DD` 기준 미국 연방 공휴일을 제외한 `businessDays` 영업일 뒤 날짜를 반환한다.
 */
export function addUsFederalBusinessDays(isoDate: string, businessDays: number): string {
  let cursor = normalizePitIsoDate(isoDate, 'isoDate');
  let remaining = Math.max(0, Math.trunc(businessDays));
  while (remaining > 0) {
    cursor = addPitCalendarDays(cursor, 1);
    if (isUsFederalBusinessDay(cursor)) {
      remaining -= 1;
    }
  }
  return cursor;
}

/**
 * 거시 시계열(`pit_macro_daily`)의 최소 허용 `available_date`(`YYYY-MM-DD`, KST 장전 기준)를 계산·정규화한다(`M1`·`Minor 4`).
 * - `DEXKOUS` (연준 H.10 Foreign Exchange Rates 주간 공표):
 *   직전 주(월~금) 일별 환율이 **다음 주 월요일 16:15 ET**(해당 월요일이 미국 연방공휴일이면 그다음 미국 연방 영업일 16:15 ET)에
 *   일괄 주간 공표되며, 이를 한국 시각(`UTC+9`)으로 환산하면 **공표 익일 아침(`05:15` 또는 `06:15 KST`, 즉 일반 주 화요일 KST ·
 *   미국 월요일 공휴일 주 수요일 KST)**부터 조회 가능하다.
 * - `DGS10` (연준 H.15 Selected Interest Rates 일간 1영업일 지연 공표):
 *   관측일 `date` 다음 미국 연방 영업일(`addUsFederalBusinessDays(date, 1)`, 미국 연방공휴일 자동 건너뜀) 16:15 ET에 공표되므로,
 *   한국 장전 기준 `max(usReleaseDay + 1 달력일, addPitWeekdayBusinessDays(date, 2))`부터 조회 가능하다.
 * - 미국 주가지수·변동성(`SP500`, `NASDAQCOM`, `VIXCLS` 등 당일 장마감 확정 시계열):
 *   최소 `date + 1` 달력일 강제(조회일 `asOfDate = T` 기준 `date < T`만 허용, 당일 `date === T` 원천 배제).
 * - 호출자가 더 보수적인(늦은) `explicitAvailableDate`를 전달한 경우 더 늦은 날짜를 유지한다.
 */
export function normalizeMacroAvailableDate(
  seriesId: string,
  obsDate: string,
  explicitAvailableDate?: string | null,
): string {
  const normSeries = seriesId.trim().toUpperCase();
  const normObsDate = normalizePitIsoDate(obsDate, 'macro.date');

  let minAvailable: string;
  if (normSeries === 'DEXKOUS') {
    const wd = new Date(`${normObsDate}T00:00:00Z`).getUTCDay();
    const daysToNextMonday = wd === 0 ? 1 : 8 - wd;
    let usReleaseDay = addPitCalendarDays(normObsDate, daysToNextMonday);
    while (!isUsFederalBusinessDay(usReleaseDay)) {
      usReleaseDay = addPitCalendarDays(usReleaseDay, 1);
    }
    minAvailable = addPitCalendarDays(usReleaseDay, 1);
  } else if (normSeries === 'DGS10') {
    const usReleaseDay = addUsFederalBusinessDays(normObsDate, 1);
    const kstAfterUsRelease = addPitCalendarDays(usReleaseDay, 1);
    const twoWeekdaysFloor = addPitWeekdayBusinessDays(normObsDate, 2);
    minAvailable = kstAfterUsRelease > twoWeekdaysFloor ? kstAfterUsRelease : twoWeekdaysFloor;
  } else {
    minAvailable = addPitCalendarDays(normObsDate, 1);
  }

  if (explicitAvailableDate !== undefined && explicitAvailableDate !== null && explicitAvailableDate.trim() !== '') {
    const normExplicit = normalizePitIsoDate(explicitAvailableDate, 'macro.availableDate');
    return normExplicit > minAvailable ? normExplicit : minAvailable;
  }
  return minAvailable;
}

function normalizeFiniteOrNull(val: number | null | undefined): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`유한한 숫자 또는 null이어야 합니다(전달값: ${String(val)}).`);
  }
  return Object.is(val, -0) ? 0 : val;
}

function normalizeRequiredFinite(val: number, fieldName: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`${fieldName}: 유한한 숫자가 필요합니다(전달값: ${String(val)}).`);
  }
  return Object.is(val, -0) ? 0 : val;
}

function normalizeSymbolCode(raw: string, fieldName = 'code'): string {
  const trimmed = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!SYMBOL_RE.test(trimmed)) {
    throw new Error(`${fieldName}: 6자리 종목코드 형식이어야 합니다('${raw}').`);
  }
  return trimmed;
}

function canonicalDigestScalar(val: unknown): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return 'null';
    const clean = Object.is(val, -0) ? 0 : val;
    return Number.isInteger(clean) ? String(clean) : clean.toPrecision(12);
  }
  if (typeof val === 'bigint') return val.toString();
  return JSON.stringify(String(val));
}

function assertNoSymlinkChain(targetAbsPath: string): void {
  const parsed = path.parse(targetAbsPath);
  const rel = path.relative(parsed.root, targetAbsPath);
  const segments = rel === '' ? [] : rel.split(path.sep).filter((s) => s.length > 0);
  let cur = parsed.root;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new Error(`PIT 웨어하우스 경로('${cur}')에 심볼릭 링크는 허용되지 않습니다.`);
    }
  }
}

/**
 * PIT 웨어하우스 DB 경로를 해석하고 운영 라이브 SQLite 충돌 여부를 검증한다.
 * - 우선순위: `options`(문자열) / `options.dbPath` -> `options.env.GON_ALPHA_WAREHOUSE_DB_PATH` ->
 *   `~/.local/share/gon-stock03/data/alpha-warehouse.sqlite`.
 * - `workspace.sqlite`·`research.sqlite`·`account-leases.sqlite`·`kis-ipc.sqlite`는 즉시 예외로 차단한다.
 */
export function resolveAlphaWarehouseDbPath(
  options?: string | AlphaWarehouseStoreOptions,
): string {
  const rawInput =
    typeof options === 'string'
      ? options.trim()
      : options?.dbPath?.trim() ||
        options?.env?.[ALPHA_WAREHOUSE_DB_ENV_KEY]?.trim() ||
        '';

  if (rawInput === ':memory:') {
    return ':memory:';
  }

  const baseHome =
    (typeof options === 'object' && options?.homeDir?.trim()) || os.homedir();
  const candidate =
    rawInput.length > 0
      ? path.resolve(rawInput)
      : path.resolve(
          baseHome,
          '.local',
          'share',
          'gon-stock03',
          'data',
          DEFAULT_ALPHA_WAREHOUSE_FILENAME,
        );

  const baseLower = path.basename(candidate).toLowerCase();
  if (FORBIDDEN_OPERATIONAL_SQLITE_FILENAMES.has(baseLower)) {
    throw new Error(
      `FORBIDDEN_LIVE_DB_TARGET: 운영·연구 원장 파일('${baseLower}')은 PIT 웨어하우스로 열 수 없습니다.`,
    );
  }
  assertNoSymlinkChain(candidate);
  for (const suffix of ['-wal', '-shm', '-journal'] as const) {
    const sidecarSt = lstatSync(`${candidate}${suffix}`, { throwIfNoEntry: false });
    if (sidecarSt?.isSymbolicLink()) {
      throw new Error(`PIT 웨어하우스 사이드카('${candidate}${suffix}')에 심볼릭 링크가 감지되었습니다.`);
    }
  }
  return candidate;
}

const WAREHOUSE_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS pit_universe_membership (
  as_of_quarter TEXT NOT NULL,
  code TEXT NOT NULL,
  track TEXT NOT NULL CHECK (track IN ('krx_stock_s', 'krx_etf_e')),
  adv20_krw REAL,
  market_cap REAL,
  is_delisted INTEGER NOT NULL DEFAULT 0 CHECK (is_delisted IN (0, 1)),
  PRIMARY KEY (as_of_quarter, code)
);
CREATE INDEX IF NOT EXISTS idx_pit_universe_track_quarter
  ON pit_universe_membership (track, as_of_quarter, code);
CREATE INDEX IF NOT EXISTS idx_pit_universe_code
  ON pit_universe_membership (code, as_of_quarter);

CREATE TABLE IF NOT EXISTS pit_daily_bars_dual (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  raw_o REAL,
  raw_h REAL,
  raw_l REAL,
  raw_c REAL,
  raw_v REAL,
  adj_o REAL NOT NULL,
  adj_h REAL NOT NULL,
  adj_l REAL NOT NULL,
  adj_c REAL NOT NULL,
  adj_v REAL NOT NULL,
  adj_factor REAL,
  halted INTEGER NOT NULL DEFAULT 0 CHECK (halted IN (0, 1)),
  source TEXT NOT NULL,
  PRIMARY KEY (code, date)
);
CREATE INDEX IF NOT EXISTS idx_pit_bars_date
  ON pit_daily_bars_dual (date, code);

CREATE TABLE IF NOT EXISTS pit_investor_flows (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  foreign_net_krw REAL,
  inst_net_krw REAL,
  pension_net_krw REAL,
  retail_net_krw REAL,
  program_net_krw REAL,
  foreign_exhaust_pct REAL,
  source TEXT NOT NULL,
  PRIMARY KEY (code, date)
);
CREATE INDEX IF NOT EXISTS idx_pit_flows_date
  ON pit_investor_flows (date, code);

CREATE TABLE IF NOT EXISTS pit_fundamentals (
  code TEXT NOT NULL,
  filing_date TEXT NOT NULL,
  fiscal_period TEXT NOT NULL,
  per REAL,
  pbr REAL,
  roe REAL,
  eps_growth REAL,
  revenue_growth REAL,
  source TEXT NOT NULL,
  PRIMARY KEY (code, filing_date, fiscal_period)
);
CREATE INDEX IF NOT EXISTS idx_pit_fundamentals_lookup
  ON pit_fundamentals (code, filing_date, fiscal_period);

CREATE TABLE IF NOT EXISTS pit_macro_daily (
  date TEXT NOT NULL,
  available_date TEXT NOT NULL,
  series_id TEXT NOT NULL,
  value REAL NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (series_id, date)
);
CREATE INDEX IF NOT EXISTS idx_pit_macro_available
  ON pit_macro_daily (series_id, available_date, date);

CREATE TABLE IF NOT EXISTS pit_etf_graph (
  as_of_date TEXT NOT NULL,
  etf_code TEXT NOT NULL,
  constituent_code TEXT NOT NULL,
  weight REAL NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (as_of_date, etf_code, constituent_code)
);
CREATE INDEX IF NOT EXISTS idx_pit_etf_graph_lookup
  ON pit_etf_graph (etf_code, as_of_date, constituent_code);

CREATE TABLE IF NOT EXISTS pit_microstructure_daily (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  open30_ret REAL,
  vwap_dev REAL,
  cttr_mean REAL,
  obi_close REAL,
  buy_volume_ratio REAL,
  tick_count INTEGER NOT NULL CHECK (tick_count > 0),
  orderbook_sample_count INTEGER NOT NULL DEFAULT 0 CHECK (orderbook_sample_count >= 0),
  PRIMARY KEY (code, date)
);
CREATE INDEX IF NOT EXISTS idx_pit_microstructure_date
  ON pit_microstructure_daily (date, code);

CREATE TABLE IF NOT EXISTS warehouse_collection_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  source_name TEXT NOT NULL,
  code TEXT,
  from_date TEXT,
  to_date TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'skipped', 'failed')),
  rows_written INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  summary_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_warehouse_runs_run_id
  ON warehouse_collection_runs (run_id, source_name);
CREATE INDEX IF NOT EXISTS idx_warehouse_runs_source_status
  ON warehouse_collection_runs (source_name, status);
`;

/**
 * Node 24 내장 `DatabaseSync` 기반 물리 분리 PIT 데이터 웨어하우스 스토어.
 */
export class AlphaWarehouseStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(options?: string | AlphaWarehouseStoreOptions) {
    this.dbPath = resolveAlphaWarehouseDbPath(options);
    const readOnly = typeof options === 'object' && options?.readOnly === true;

    if (this.dbPath !== ':memory:' && !readOnly) {
      const parentDir = path.dirname(this.dbPath);
      if (!existsSync(parentDir)) {
        mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      }
    }

    this.db = readOnly
      ? new DatabaseSync(this.dbPath, { readOnly: true })
      : new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (!readOnly) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.ensureSchema();
    }
  }

  /** 7개 PIT 핵심 테이블 + `warehouse_collection_runs` 메타 테이블을 멱등 생성·마이그레이션한다. */
  ensureSchema(): void {
    this.assertOpen();
    this.db.exec(WAREHOUSE_SCHEMA_DDL);
    const cols = this.db
      .prepare(`PRAGMA table_info(warehouse_collection_runs)`)
      .all() as Array<{ name?: unknown }>;
    const hasSummaryCol = cols.some((c) => c.name === 'summary_json');
    if (!hasSummaryCol) {
      this.db.exec(`ALTER TABLE warehouse_collection_runs ADD COLUMN summary_json TEXT;`);
    }
  }

  /** DB 연결을 안전하게 닫는다(멱등). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('AlphaWarehouseStore가 이미 닫혔습니다.');
    }
  }

  private runInTransaction<T>(work: () => T): T {
    this.assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ROLLBACK 실패 무시 후 원본 오류 재전파
      }
      throw err;
    }
  }

  /**
   * 1. `pit_universe_membership` 배치 업서트.
   * @returns 적재(업서트)된 행 수
   */
  upsertUniverseMembership(rows: readonly PitUniverseMembershipRow[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO pit_universe_membership (
          as_of_quarter, code, track, adv20_krw, market_cap, is_delisted
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(as_of_quarter, code) DO UPDATE SET
          track = excluded.track,
          adv20_krw = excluded.adv20_krw,
          market_cap = excluded.market_cap,
          is_delisted = excluded.is_delisted
      `);
      let count = 0;
      for (const r of rows) {
        const q = r.asOfQuarter.trim().toUpperCase();
        if (!QUARTER_RE.test(q)) {
          throw new Error(`asOfQuarter 형식이 올바르지 않습니다('${r.asOfQuarter}', 예: '2024Q1').`);
        }
        if (r.track !== 'krx_stock_s' && r.track !== 'krx_etf_e') {
          throw new Error(`허용되지 않는 트랙입니다('${String(r.track)}').`);
        }
        const code = normalizeSymbolCode(r.code, 'universe.code');
        stmt.run(
          q,
          code,
          r.track,
          normalizeFiniteOrNull(r.adv20Krw),
          normalizeFiniteOrNull(r.marketCap),
          r.isDelisted ? 1 : 0,
        );
        count += 1;
      }
      return count;
    });
  }

  /** 분기(`YYYYQ[1-4]`) 및 선택 트랙 기준 유니버스 구성 종목을 오름차순 조회한다. */
  queryUniverseAsOfQuarter(
    asOfQuarter: string,
    track?: AlphaWarehouseTrack,
  ): PitUniverseMembershipRow[] {
    this.assertOpen();
    const q = asOfQuarter.trim().toUpperCase();
    if (!QUARTER_RE.test(q)) {
      throw new Error(`asOfQuarter 형식이 올바르지 않습니다('${asOfQuarter}').`);
    }
    const rawRows = (
      track
        ? this.db
            .prepare(
              `SELECT as_of_quarter, code, track, adv20_krw, market_cap, is_delisted
               FROM pit_universe_membership
               WHERE as_of_quarter = ? AND track = ?
               ORDER BY code ASC`,
            )
            .all(q, track)
        : this.db
            .prepare(
              `SELECT as_of_quarter, code, track, adv20_krw, market_cap, is_delisted
               FROM pit_universe_membership
               WHERE as_of_quarter = ?
               ORDER BY code ASC`,
            )
            .all(q)
    ) as Array<Record<string, unknown>>;

    return rawRows.map((row) => ({
      asOfQuarter: String(row.as_of_quarter),
      code: String(row.code),
      track: row.track as AlphaWarehouseTrack,
      adv20Krw: typeof row.adv20_krw === 'number' ? row.adv20_krw : null,
      marketCap: typeof row.market_cap === 'number' ? row.market_cap : null,
      isDelisted: Number(row.is_delisted) === 1,
    }));
  }

  /**
   * 2. `pit_daily_bars_dual` 배치 업서트 (`raw`+`adjusted` 이중 시세).
   * - `adj_only`(`raw_c IS NULL`) 행으로 재업서트할 때 이미 유효한 `raw`가 적재되어 있으면
   *   기존 `raw_*`와 이중 시세 `source`를 함께 보존하고 `adj_factor`를 `excluded.adj_c / raw_c`로 일관 재산출하여
   *   `raw_* != NULL`인데 `source = '*_adj_only'`로 기록되는 출처 모순을 차단한다(`Minor 5`).
   * @returns 적재(업서트)된 행 수
   */
  upsertDailyBarsDual(rows: readonly PitDailyBarDualRow[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO pit_daily_bars_dual (
          code, date,
          raw_o, raw_h, raw_l, raw_c, raw_v,
          adj_o, adj_h, adj_l, adj_c, adj_v,
          adj_factor, halted, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code, date) DO UPDATE SET
          raw_o = CASE WHEN excluded.raw_c IS NOT NULL THEN excluded.raw_o ELSE pit_daily_bars_dual.raw_o END,
          raw_h = CASE WHEN excluded.raw_c IS NOT NULL THEN excluded.raw_h ELSE pit_daily_bars_dual.raw_h END,
          raw_l = CASE WHEN excluded.raw_c IS NOT NULL THEN excluded.raw_l ELSE pit_daily_bars_dual.raw_l END,
          raw_c = CASE WHEN excluded.raw_c IS NOT NULL THEN excluded.raw_c ELSE pit_daily_bars_dual.raw_c END,
          raw_v = CASE WHEN excluded.raw_c IS NOT NULL THEN excluded.raw_v ELSE pit_daily_bars_dual.raw_v END,
          adj_o = excluded.adj_o,
          adj_h = excluded.adj_h,
          adj_l = excluded.adj_l,
          adj_c = excluded.adj_c,
          adj_v = excluded.adj_v,
          adj_factor = CASE
            WHEN excluded.raw_c IS NOT NULL THEN excluded.adj_factor
            WHEN pit_daily_bars_dual.raw_c IS NOT NULL AND pit_daily_bars_dual.raw_c > 0
              THEN excluded.adj_c / pit_daily_bars_dual.raw_c
            ELSE NULL
          END,
          halted = excluded.halted,
          source = CASE
            WHEN excluded.raw_c IS NOT NULL THEN excluded.source
            WHEN pit_daily_bars_dual.raw_c IS NOT NULL THEN pit_daily_bars_dual.source
            ELSE excluded.source
          END
      `);
      let count = 0;
      for (const r of rows) {
        const code = normalizeSymbolCode(r.code, 'bars.code');
        const date = normalizePitIsoDate(r.date, 'bars.date');
        const source = r.source.trim();
        if (!source) throw new Error('bars.source는 비어 있을 수 없습니다.');
        stmt.run(
          code,
          date,
          normalizeFiniteOrNull(r.rawO),
          normalizeFiniteOrNull(r.rawH),
          normalizeFiniteOrNull(r.rawL),
          normalizeFiniteOrNull(r.rawC),
          normalizeFiniteOrNull(r.rawV),
          normalizeRequiredFinite(r.adjO, 'bars.adjO'),
          normalizeRequiredFinite(r.adjH, 'bars.adjH'),
          normalizeRequiredFinite(r.adjL, 'bars.adjL'),
          normalizeRequiredFinite(r.adjC, 'bars.adjC'),
          normalizeRequiredFinite(r.adjV, 'bars.adjV'),
          normalizeFiniteOrNull(r.adjFactor),
          r.halted ? 1 : 0,
          source,
        );
        count += 1;
      }
      return count;
    });
  }

  /**
   * 기준일(`asOfDate`)까지의 이중 일봉 시계열을 조회한다(기본 `date <= asOfDate`, `strictBefore: true` 시 `date < asOfDate`).
   */
  queryDailyBarsAsOf(
    code: string,
    asOfDate: string,
    options?: { fromDate?: string; strictBefore?: boolean },
  ): PitDailyBarDualRow[] {
    this.assertOpen();
    const normCode = normalizeSymbolCode(code, 'bars.code');
    const normAsOf = normalizePitIsoDate(asOfDate, 'asOfDate');
    const normFrom = options?.fromDate ? normalizePitIsoDate(options.fromDate, 'fromDate') : '0000-01-01';
    const op = options?.strictBefore === true ? '<' : '<=';
    const rows = this.db
      .prepare(
        `SELECT code, date, raw_o, raw_h, raw_l, raw_c, raw_v,
                adj_o, adj_h, adj_l, adj_c, adj_v, adj_factor, halted, source
         FROM pit_daily_bars_dual
         WHERE code = ? AND date >= ? AND date ${op} ?
         ORDER BY date ASC`,
      )
      .all(normCode, normFrom, normAsOf) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      code: String(row.code),
      date: String(row.date),
      rawO: typeof row.raw_o === 'number' ? row.raw_o : null,
      rawH: typeof row.raw_h === 'number' ? row.raw_h : null,
      rawL: typeof row.raw_l === 'number' ? row.raw_l : null,
      rawC: typeof row.raw_c === 'number' ? row.raw_c : null,
      rawV: typeof row.raw_v === 'number' ? row.raw_v : null,
      adjO: Number(row.adj_o),
      adjH: Number(row.adj_h),
      adjL: Number(row.adj_l),
      adjC: Number(row.adj_c),
      adjV: Number(row.adj_v),
      adjFactor: typeof row.adj_factor === 'number' ? row.adj_factor : null,
      halted: Number(row.halted) === 1,
      source: String(row.source),
    }));
  }

  /** `--resume` 증분 판단을 위해 종목별 적재된 일봉 최소·최대 일자 및 행 수를 반환한다. */
  getBarCoverageByCode(): Map<string, { minDate: string; maxDate: string; rowCount: number; hasRaw: boolean }> {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT code, MIN(date) AS min_date, MAX(date) AS max_date, COUNT(*) AS cnt,
                SUM(CASE WHEN raw_c IS NOT NULL THEN 1 ELSE 0 END) AS raw_cnt
         FROM pit_daily_bars_dual
         GROUP BY code`,
      )
      .all() as Array<Record<string, unknown>>;
    const map = new Map<string, { minDate: string; maxDate: string; rowCount: number; hasRaw: boolean }>();
    for (const r of rows) {
      map.set(String(r.code), {
        minDate: String(r.min_date),
        maxDate: String(r.max_date),
        rowCount: Number(r.cnt),
        hasRaw: Number(r.raw_cnt) > 0,
      });
    }
    return map;
  }

  /**
   * 3. `pit_investor_flows` 배치 업서트.
   * @returns 적재(업서트)된 행 수
   */
  upsertInvestorFlows(rows: readonly PitInvestorFlowRow[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO pit_investor_flows (
          code, date,
          foreign_net_krw, inst_net_krw, pension_net_krw,
          retail_net_krw, program_net_krw, foreign_exhaust_pct, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code, date) DO UPDATE SET
          foreign_net_krw = COALESCE(excluded.foreign_net_krw, pit_investor_flows.foreign_net_krw),
          inst_net_krw = COALESCE(excluded.inst_net_krw, pit_investor_flows.inst_net_krw),
          pension_net_krw = COALESCE(excluded.pension_net_krw, pit_investor_flows.pension_net_krw),
          retail_net_krw = COALESCE(excluded.retail_net_krw, pit_investor_flows.retail_net_krw),
          program_net_krw = COALESCE(excluded.program_net_krw, pit_investor_flows.program_net_krw),
          foreign_exhaust_pct = COALESCE(excluded.foreign_exhaust_pct, pit_investor_flows.foreign_exhaust_pct),
          source = excluded.source
      `);
      let count = 0;
      for (const r of rows) {
        const foreignNet = normalizeFiniteOrNull(r.foreignNetKrw);
        const instNet = normalizeFiniteOrNull(r.instNetKrw);
        const pensionNet = normalizeFiniteOrNull(r.pensionNetKrw);
        const retailNet = normalizeFiniteOrNull(r.retailNetKrw);
        const programNet = normalizeFiniteOrNull(r.programNetKrw);
        const foreignExhaust = normalizeFiniteOrNull(r.foreignExhaustPct);
        // 전 수급·소진율 필드가 모두 NULL인 무의미 스텁 행은 적재 대상에서 제외한다(M2).
        if (
          foreignNet === null &&
          instNet === null &&
          pensionNet === null &&
          retailNet === null &&
          programNet === null &&
          foreignExhaust === null
        ) {
          continue;
        }
        const code = normalizeSymbolCode(r.code, 'flows.code');
        const date = normalizePitIsoDate(r.date, 'flows.date');
        const source = r.source.trim();
        if (!source) throw new Error('flows.source는 비어 있을 수 없습니다.');
        stmt.run(
          code,
          date,
          foreignNet,
          instNet,
          pensionNet,
          retailNet,
          programNet,
          foreignExhaust,
          source,
        );
        count += 1;
      }
      return count;
    });
  }

  /** 기준일(`asOfDate`)까지의 투자자별 수급 시계열을 조회한다. */
  queryInvestorFlowsAsOf(
    code: string,
    asOfDate: string,
    options?: { fromDate?: string; strictBefore?: boolean },
  ): PitInvestorFlowRow[] {
    this.assertOpen();
    const normCode = normalizeSymbolCode(code, 'flows.code');
    const normAsOf = normalizePitIsoDate(asOfDate, 'asOfDate');
    const normFrom = options?.fromDate ? normalizePitIsoDate(options.fromDate, 'fromDate') : '0000-01-01';
    const op = options?.strictBefore === true ? '<' : '<=';
    const rows = this.db
      .prepare(
        `SELECT code, date, foreign_net_krw, inst_net_krw, pension_net_krw,
                retail_net_krw, program_net_krw, foreign_exhaust_pct, source
         FROM pit_investor_flows
         WHERE code = ? AND date >= ? AND date ${op} ?
         ORDER BY date ASC`,
      )
      .all(normCode, normFrom, normAsOf) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      code: String(row.code),
      date: String(row.date),
      foreignNetKrw: typeof row.foreign_net_krw === 'number' ? row.foreign_net_krw : null,
      instNetKrw: typeof row.inst_net_krw === 'number' ? row.inst_net_krw : null,
      pensionNetKrw: typeof row.pension_net_krw === 'number' ? row.pension_net_krw : null,
      retailNetKrw: typeof row.retail_net_krw === 'number' ? row.retail_net_krw : null,
      programNetKrw: typeof row.program_net_krw === 'number' ? row.program_net_krw : null,
      foreignExhaustPct: typeof row.foreign_exhaust_pct === 'number' ? row.foreign_exhaust_pct : null,
      source: String(row.source),
    }));
  }

  /** `--resume` 증분 판단을 위해 종목별 적재된 수급 최소·최대 일자 및 행 수를 반환한다. */
  getFlowCoverageByCode(): Map<string, { minDate: string; maxDate: string; rowCount: number }> {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT code, MIN(date) AS min_date, MAX(date) AS max_date, COUNT(*) AS cnt
         FROM pit_investor_flows
         GROUP BY code`,
      )
      .all() as Array<Record<string, unknown>>;
    const map = new Map<string, { minDate: string; maxDate: string; rowCount: number }>();
    for (const r of rows) {
      map.set(String(r.code), {
        minDate: String(r.min_date),
        maxDate: String(r.max_date),
        rowCount: Number(r.cnt),
      });
    }
    return map;
  }

  /**
   * 4. `pit_fundamentals` 배치 업서트.
   * - 모든 재무 지표(`per`, `pbr`, `roe`, `epsGrowth`, `revenueGrowth`)가 `null`인 무의미 행은 적재를 거부한다(`M3`).
   * - `ON CONFLICT DO UPDATE`에 `COALESCE`를 적용해 기존에 확보된 정상 재무 지표를 부분 `NULL` 응답이 덮어쓰지 못하도록 보호한다(`M3`).
   * @returns 적재(업서트)된 행 수
   */
  upsertFundamentals(rows: readonly PitFundamentalRow[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO pit_fundamentals (
          code, filing_date, fiscal_period,
          per, pbr, roe, eps_growth, revenue_growth, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code, filing_date, fiscal_period) DO UPDATE SET
          per = COALESCE(excluded.per, pit_fundamentals.per),
          pbr = COALESCE(excluded.pbr, pit_fundamentals.pbr),
          roe = COALESCE(excluded.roe, pit_fundamentals.roe),
          eps_growth = COALESCE(excluded.eps_growth, pit_fundamentals.eps_growth),
          revenue_growth = COALESCE(excluded.revenue_growth, pit_fundamentals.revenue_growth),
          source = excluded.source
      `);
      let count = 0;
      for (const r of rows) {
        const per = normalizeFiniteOrNull(r.per);
        const pbr = normalizeFiniteOrNull(r.pbr);
        const roe = normalizeFiniteOrNull(r.roe);
        const epsGrowth = normalizeFiniteOrNull(r.epsGrowth);
        const revenueGrowth = normalizeFiniteOrNull(r.revenueGrowth);
        if (
          per === null &&
          pbr === null &&
          roe === null &&
          epsGrowth === null &&
          revenueGrowth === null
        ) {
          continue;
        }
        const code = normalizeSymbolCode(r.code, 'fundamentals.code');
        const filingDate = normalizePitIsoDate(r.filingDate, 'fundamentals.filingDate');
        const fiscalPeriod = r.fiscalPeriod.trim();
        const source = r.source.trim();
        if (!fiscalPeriod) throw new Error('fundamentals.fiscalPeriod는 비어 있을 수 없습니다.');
        if (!source) throw new Error('fundamentals.source는 비어 있을 수 없습니다.');
        stmt.run(
          code,
          filingDate,
          fiscalPeriod,
          per,
          pbr,
          roe,
          epsGrowth,
          revenueGrowth,
          source,
        );
        count += 1;
      }
      return count;
    });
  }

  /**
   * [Look-Ahead 원천 차단] 기준일(`asOfDate`) 장전 시점에 이미 공표 완료된 재무 데이터만 조회한다.
   * - **반드시 `filing_date < asOfDate`** 조건만 허용하며, 당일(`filing_date === asOfDate`) 및 미래 공시는 절대 포함하지 않는다.
   * @returns `(filing_date ASC, fiscal_period ASC)` 정렬된 공표 이력 배열
   */
  queryFundamentalsAsOf(code: string, asOfDate: string): PitFundamentalRow[] {
    this.assertOpen();
    const normCode = normalizeSymbolCode(code, 'fundamentals.code');
    const normAsOf = normalizePitIsoDate(asOfDate, 'asOfDate');
    const rows = this.db
      .prepare(
        `SELECT code, filing_date, fiscal_period, per, pbr, roe, eps_growth, revenue_growth, source
         FROM pit_fundamentals
         WHERE code = ? AND filing_date < ?
         ORDER BY filing_date ASC, fiscal_period ASC`,
      )
      .all(normCode, normAsOf) as Array<Record<string, unknown>>;

    return rows
      .filter((row) => String(row.filing_date) < normAsOf)
      .map((row) => ({
        code: String(row.code),
        filingDate: String(row.filing_date),
        fiscalPeriod: String(row.fiscal_period),
        per: typeof row.per === 'number' ? row.per : null,
        pbr: typeof row.pbr === 'number' ? row.pbr : null,
        roe: typeof row.roe === 'number' ? row.roe : null,
        epsGrowth: typeof row.eps_growth === 'number' ? row.eps_growth : null,
        revenueGrowth: typeof row.revenue_growth === 'number' ? row.revenue_growth : null,
        source: String(row.source),
      }));
  }

  /**
   * 5. `pit_macro_daily` 배치 업서트.
   * - `DGS10`은 최소 `date + 2` 평일 영업일, 미국 지수·환율(`SP500`, `NASDAQCOM`, `VIXCLS`, `DEXKOUS`)은
   *   최소 `date + 1` 달력일로 `available_date`를 자동 보수 정규화한다.
   */
  upsertMacroDaily(rows: readonly PitMacroDailyInputRow[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO pit_macro_daily (
          date, available_date, series_id, value, source
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(series_id, date) DO UPDATE SET
          available_date = CASE
            WHEN excluded.available_date > pit_macro_daily.available_date
            THEN excluded.available_date
            ELSE pit_macro_daily.available_date
          END,
          value = excluded.value,
          source = excluded.source
      `);
      let count = 0;
      for (const r of rows) {
        const seriesId = r.seriesId.trim().toUpperCase();
        if (!SERIES_ID_RE.test(seriesId)) {
          throw new Error(`macro.seriesId 형식이 올바르지 않습니다('${r.seriesId}').`);
        }
        const date = normalizePitIsoDate(r.date, 'macro.date');
        const availableDate = normalizeMacroAvailableDate(seriesId, date, r.availableDate);
        const value = normalizeRequiredFinite(r.value, 'macro.value');
        const source = r.source.trim();
        if (!source) throw new Error('macro.source는 비어 있을 수 없습니다.');
        stmt.run(date, availableDate, seriesId, value, source);
        count += 1;
      }
      return count;
    });
  }

  /**
   * [Look-Ahead 원천 차단] 기준일(`asOfDate`) 시점에 공표·이용 가능한 거시 시계열만 조회한다.
   * - SQL 계층의 `available_date <= asOfDate` 조건과 런타임 `normalizeMacroAvailableDate` 이중 가드를 동시 적용하여
   *   `DGS10`(`T-1` 제외, `<= T-2`만 허용) 및 `SP500`/`NASDAQCOM`/`VIXCLS`/`DEXKOUS`(`T` 제외, `< T`만 허용) 규칙을 절대 보장한다.
   */
  queryMacroAsOf(
    seriesId: string,
    asOfDate: string,
    options?: { fromDate?: string },
  ): PitMacroDailyRow[] {
    this.assertOpen();
    const normSeries = seriesId.trim().toUpperCase();
    if (!SERIES_ID_RE.test(normSeries)) {
      throw new Error(`macro.seriesId 형식이 올바르지 않습니다('${seriesId}').`);
    }
    const normAsOf = normalizePitIsoDate(asOfDate, 'asOfDate');
    const normFrom = options?.fromDate ? normalizePitIsoDate(options.fromDate, 'fromDate') : '0000-01-01';
    const rows = this.db
      .prepare(
        `SELECT date, available_date, series_id, value, source
         FROM pit_macro_daily
         WHERE series_id = ? AND available_date <= ? AND date >= ?
         ORDER BY date ASC`,
      )
      .all(normSeries, normAsOf, normFrom) as Array<Record<string, unknown>>;

    const verified: PitMacroDailyRow[] = [];
    for (const row of rows) {
      const obsDate = String(row.date);
      const storedAvail = String(row.available_date);
      const effectiveAvail = normalizeMacroAvailableDate(normSeries, obsDate, storedAvail);
      if (effectiveAvail <= normAsOf) {
        verified.push({
          date: obsDate,
          availableDate: effectiveAvail,
          seriesId: String(row.series_id),
          value: Number(row.value),
          source: String(row.source),
        });
      }
    }
    return verified;
  }

  /**
   * 6. `pit_etf_graph` 배치 업서트.
   * @returns 적재(업서트)된 행 수
   */
  upsertEtfGraph(rows: readonly PitEtfGraphRow[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO pit_etf_graph (
          as_of_date, etf_code, constituent_code, weight, source
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(as_of_date, etf_code, constituent_code) DO UPDATE SET
          weight = excluded.weight,
          source = excluded.source
      `);
      let count = 0;
      for (const r of rows) {
        const asOfDate = normalizePitIsoDate(r.asOfDate, 'etfGraph.asOfDate');
        const etfCode = normalizeSymbolCode(r.etfCode, 'etfGraph.etfCode');
        const constituentCode = r.constituentCode.trim().toUpperCase();
        if (!constituentCode || constituentCode.length > 32) {
          throw new Error(`etfGraph.constituentCode가 유효하지 않습니다('${r.constituentCode}').`);
        }
        const weight = normalizeRequiredFinite(r.weight, 'etfGraph.weight');
        if (weight < 0) {
          throw new Error(`etfGraph.weight는 음수일 수 없습니다(${weight}).`);
        }
        const source = r.source.trim();
        if (!source) throw new Error('etfGraph.source는 비어 있을 수 없습니다.');
        stmt.run(asOfDate, etfCode, constituentCode, weight, source);
        count += 1;
      }
      return count;
    });
  }

  /**
   * [Look-Ahead 원천 차단] 기준일(`asOfDate`) 이하(`as_of_date <= asOfDate`) 중 가장 최신 ETF PDF 구성종목 스냅샷만 반환한다.
   * - 기준일 이전 스냅샷이 존재하지 않으면 미래 스냅샷을 절대 소급하지 않고 빈 배열(`[]`)을 반환한다.
   */
  queryEtfGraphAsOf(etfCode: string, asOfDate: string): PitEtfGraphRow[] {
    this.assertOpen();
    const normEtf = normalizeSymbolCode(etfCode, 'etfGraph.etfCode');
    const normAsOf = normalizePitIsoDate(asOfDate, 'asOfDate');
    const latestRow = this.db
      .prepare(
        `SELECT MAX(as_of_date) AS latest_as_of
         FROM pit_etf_graph
         WHERE etf_code = ? AND as_of_date <= ?`,
      )
      .get(normEtf, normAsOf) as { latest_as_of?: unknown } | undefined;

    const latestAsOf =
      typeof latestRow?.latest_as_of === 'string' && latestRow.latest_as_of <= normAsOf
        ? latestRow.latest_as_of
        : null;
    if (!latestAsOf) return [];

    const rows = this.db
      .prepare(
        `SELECT as_of_date, etf_code, constituent_code, weight, source
         FROM pit_etf_graph
         WHERE etf_code = ? AND as_of_date = ?
         ORDER BY weight DESC, constituent_code ASC`,
      )
      .all(normEtf, latestAsOf) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      asOfDate: String(row.as_of_date),
      etfCode: String(row.etf_code),
      constituentCode: String(row.constituent_code),
      weight: Number(row.weight),
      source: String(row.source),
    }));
  }

  /**
   * 7. `pit_microstructure_daily` 배치 업서트 (`tickCount > 0` 레코드만 적재하며 무체결 행은 자동 제외).
   * @returns 실제 적재(업서트)된 행 수
   */
  upsertMicrostructureDaily(rows: readonly PitMicrostructureDailyRow[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO pit_microstructure_daily (
          code, date,
          open30_ret, vwap_dev, cttr_mean, obi_close, buy_volume_ratio,
          tick_count, orderbook_sample_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code, date) DO UPDATE SET
          open30_ret = excluded.open30_ret,
          vwap_dev = excluded.vwap_dev,
          cttr_mean = excluded.cttr_mean,
          obi_close = excluded.obi_close,
          buy_volume_ratio = excluded.buy_volume_ratio,
          tick_count = excluded.tick_count,
          orderbook_sample_count = excluded.orderbook_sample_count
      `);
      let count = 0;
      for (const r of rows) {
        if (!Number.isInteger(r.tickCount) || r.tickCount <= 0) {
          continue;
        }
        const code = normalizeSymbolCode(r.code, 'microstructure.code');
        const date = normalizePitIsoDate(r.date, 'microstructure.date');
        const obSamples =
          Number.isInteger(r.orderbookSampleCount) && r.orderbookSampleCount >= 0
            ? r.orderbookSampleCount
            : 0;
        stmt.run(
          code,
          date,
          normalizeFiniteOrNull(r.open30Ret),
          normalizeFiniteOrNull(r.vwapDev),
          normalizeFiniteOrNull(r.cttrMean),
          normalizeFiniteOrNull(r.obiClose),
          normalizeFiniteOrNull(r.buyVolumeRatio),
          r.tickCount,
          obSamples,
        );
        count += 1;
      }
      return count;
    });
  }

  /**
   * `[fromDate, toDate]` 구간의 유효 체결(`tick_count > 0`) 일별 미시구조 요약을 조회한다.
   */
  queryMicrostructureAsOf(
    code: string,
    fromDate: string,
    toDate: string,
  ): PitMicrostructureDailyRow[] {
    this.assertOpen();
    const normCode = normalizeSymbolCode(code, 'microstructure.code');
    const normFrom = normalizePitIsoDate(fromDate, 'fromDate');
    const normTo = normalizePitIsoDate(toDate, 'toDate');
    if (normFrom > normTo) return [];

    const rows = this.db
      .prepare(
        `SELECT code, date, open30_ret, vwap_dev, cttr_mean, obi_close, buy_volume_ratio,
                tick_count, orderbook_sample_count
         FROM pit_microstructure_daily
         WHERE code = ? AND tick_count > 0 AND date BETWEEN ? AND ?
         ORDER BY date ASC`,
      )
      .all(normCode, normFrom, normTo) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      code: String(row.code),
      date: String(row.date),
      open30Ret: typeof row.open30_ret === 'number' ? row.open30_ret : null,
      vwapDev: typeof row.vwap_dev === 'number' ? row.vwap_dev : null,
      cttrMean: typeof row.cttr_mean === 'number' ? row.cttr_mean : null,
      obiClose: typeof row.obi_close === 'number' ? row.obi_close : null,
      buyVolumeRatio: typeof row.buy_volume_ratio === 'number' ? row.buy_volume_ratio : null,
      tickCount: Number(row.tick_count),
      orderbookSampleCount: Number(row.orderbook_sample_count),
    }));
  }

  /** `--resume` 판정을 위해 소스·종목별 과거 성공(`status = 'ok'`) 실행 중 가장 이른 요청 `from_date`를 조회한다. */
  getMinCompletedRequestedFromByCode(
    sourceName: WarehouseCollectionSource,
  ): Map<string, string> {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT code, MIN(from_date) AS min_req_from
         FROM warehouse_collection_runs
         WHERE source_name = ? AND status = 'ok' AND code IS NOT NULL AND from_date IS NOT NULL
         GROUP BY code`,
      )
      .all(sourceName) as Array<Record<string, unknown>>;
    const map = new Map<string, string>();
    for (const r of rows) {
      if (typeof r.code === 'string' && typeof r.min_req_from === 'string') {
        map.set(r.code, r.min_req_from);
      }
    }
    return map;
  }

  /** `warehouse_collection_runs`에 단건 수집 결과를 기록한다. */
  recordCollectionRun(entry: WarehouseCollectionRunInput): number {
    return this.recordCollectionRunsBatch([entry]);
  }

  /** `warehouse_collection_runs`에 다건 수집 결과를 단일 트랜잭션으로 기록한다. */
  recordCollectionRunsBatch(entries: readonly WarehouseCollectionRunInput[]): number {
    if (entries.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO warehouse_collection_runs (
          run_id, source_name, code, from_date, to_date,
          status, rows_written, reason, summary_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let count = 0;
      for (const e of entries) {
        stmt.run(
          e.runId.trim(),
          e.sourceName,
          e.code ? e.code.trim() : null,
          e.fromDate ? e.fromDate.trim() : null,
          e.toDate ? e.toDate.trim() : null,
          e.status,
          Math.max(0, Math.trunc(e.rowsWritten)),
          e.reason ? e.reason.trim() : null,
          e.summaryJson ? e.summaryJson.trim() : null,
          e.startedAt,
          e.finishedAt,
        );
        count += 1;
      }
      return count;
    });
  }

  /**
   * 완료된 KRX 거래일(`maxCompletedDate`)을 초과하는 미완료 당일·미래 일봉/수급/미시구조 레코드를 정리한다(`M2` 교정용).
   */
  purgeUncompletedTradingRowsAfter(maxCompletedDate: string): {
    barsDeleted: number;
    flowsDeleted: number;
    microstructureDeleted: number;
  } {
    const cutoff = normalizePitIsoDate(maxCompletedDate, 'maxCompletedDate');
    return this.runInTransaction(() => {
      const bRes = this.db
        .prepare(`DELETE FROM pit_daily_bars_dual WHERE date > ?`)
        .run(cutoff);
      const fRes = this.db
        .prepare(`DELETE FROM pit_investor_flows WHERE date > ?`)
        .run(cutoff);
      const mRes = this.db
        .prepare(`DELETE FROM pit_microstructure_daily WHERE date > ?`)
        .run(cutoff);
      return {
        barsDeleted: Number(bRes.changes ?? 0),
        flowsDeleted: Number(fRes.changes ?? 0),
        microstructureDeleted: Number(mRes.changes ?? 0),
      };
    });
  }

  /**
   * 저장된 `pit_macro_daily` 행들의 `available_date`를 최신 `normalizeMacroAvailableDate()` 규칙에 맞춰 일괄 재정규화한다(`M1` 교정용).
   */
  recomputeStoredMacroAvailableDates(seriesId?: string): number {
    const targetSeries = seriesId?.trim().toUpperCase();
    return this.runInTransaction(() => {
      const rows = (
        targetSeries
          ? this.db
              .prepare(`SELECT series_id, date, available_date FROM pit_macro_daily WHERE series_id = ?`)
              .all(targetSeries)
          : this.db.prepare(`SELECT series_id, date, available_date FROM pit_macro_daily`).all()
      ) as Array<{ series_id: string; date: string; available_date: string }>;

      const updateStmt = this.db.prepare(
        `UPDATE pit_macro_daily SET available_date = ? WHERE series_id = ? AND date = ?`,
      );
      let updated = 0;
      for (const r of rows) {
        const corrected = normalizeMacroAvailableDate(r.series_id, r.date, null);
        if (corrected !== r.available_date) {
          updateStmt.run(corrected, r.series_id, r.date);
          updated += 1;
        }
      }
      return updated;
    });
  }

  /**
   * 대상 종목 집합(`codes`) 및 분기 범위(`[startQuarter, endQuarter]`)에 한해 기존 멤버십 잔류 행(상폐 직후 분기 등)을
   * 단일 트랜잭션 안에서 정리한 뒤 새 멤버십 행(`rows`)을 업서트한다(`R2 Major 1` · `R3 Minor 3`).
   * - 범위 밖 분기(`as_of_quarter < startQuarter` 또는 `as_of_quarter > endQuarter`)와 `codes`에 포함되지 않은 종목(예: 일봉 수집 실패 종목)의 기존 이력은 삭제하거나 덮어쓰지 않고 그대로 보존한다.
   * - `rows`에 `codes` 또는 `[startQuarter, endQuarter]` 범위를 벗어나는 행이 포함되면 Fail-Closed 예외를 던진다.
   */
  replaceScopedUniverseMembership(params: {
    codes: readonly string[];
    startQuarter: string;
    endQuarter: string;
    rows: readonly PitUniverseMembershipRow[];
  }): number {
    const startQ = params.startQuarter.trim().toUpperCase();
    const endQ = params.endQuarter.trim().toUpperCase();
    if (!QUARTER_RE.test(startQ)) {
      throw new Error(`startQuarter 형식이 올바르지 않습니다('${params.startQuarter}').`);
    }
    if (!QUARTER_RE.test(endQ)) {
      throw new Error(`endQuarter 형식이 올바르지 않습니다('${params.endQuarter}').`);
    }

    const targetCodes = new Set<string>();
    for (const rawCode of params.codes) {
      targetCodes.add(normalizeSymbolCode(rawCode, 'universe.codes'));
    }

    const normalizedRows: Array<{
      q: string;
      code: string;
      track: AlphaWarehouseTrack;
      adv20Krw: number | null;
      marketCap: number | null;
      isDelisted: number;
    }> = [];
    for (const r of params.rows) {
      const q = r.asOfQuarter.trim().toUpperCase();
      if (!QUARTER_RE.test(q)) {
        throw new Error(`asOfQuarter 형식이 올바르지 않습니다('${r.asOfQuarter}').`);
      }
      if (q < startQ || q > endQ) {
        throw new Error(
          `replaceScopedUniverseMembership 범위 밖 분기 행이 전달되었습니다('${q}' not in [${startQ}, ${endQ}]).`,
        );
      }
      if (r.track !== 'krx_stock_s' && r.track !== 'krx_etf_e') {
        throw new Error(`허용되지 않는 트랙입니다('${String(r.track)}').`);
      }
      const code = normalizeSymbolCode(r.code, 'universe.code');
      if (!targetCodes.has(code)) {
        throw new Error(
          `replaceScopedUniverseMembership 대상 codes 밖의 종목 행이 전달되었습니다('${code}').`,
        );
      }
      normalizedRows.push({
        q,
        code,
        track: r.track,
        adv20Krw: normalizeFiniteOrNull(r.adv20Krw),
        marketCap: normalizeFiniteOrNull(r.marketCap),
        isDelisted: r.isDelisted ? 1 : 0,
      });
    }

    if (startQ > endQ || (targetCodes.size === 0 && normalizedRows.length === 0)) {
      return 0;
    }

    return this.runInTransaction(() => {
      if (targetCodes.size > 0) {
        const delStmt = this.db.prepare(`
          DELETE FROM pit_universe_membership
          WHERE code = ? AND as_of_quarter >= ? AND as_of_quarter <= ?
        `);
        for (const code of targetCodes) {
          delStmt.run(code, startQ, endQ);
        }
      }

      if (normalizedRows.length === 0) return 0;

      const upsertStmt = this.db.prepare(`
        INSERT INTO pit_universe_membership (
          as_of_quarter, code, track, adv20_krw, market_cap, is_delisted
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(as_of_quarter, code) DO UPDATE SET
          track = excluded.track,
          adv20_krw = excluded.adv20_krw,
          market_cap = excluded.market_cap,
          is_delisted = excluded.is_delisted
      `);
      let count = 0;
      for (const nr of normalizedRows) {
        upsertStmt.run(nr.q, nr.code, nr.track, nr.adv20Krw, nr.marketCap, nr.isDelisted);
        count += 1;
      }
      return count;
    });
  }

  /**
   * `pit_universe_membership`에 아직 존재하지 않는 `(as_of_quarter, code)` 행만 비파괴 삽입한다(`ON CONFLICT DO NOTHING`).
   * - 분기 중간 `--from` 실행 시 직전 20거래일 창이 불완전하면 기존 정상 `adv20_krw` 행을 덮어쓰지 않고 보존하기 위해 사용한다(`R3 Major 1`).
   */
  insertUniverseMembershipIfAbsent(rows: readonly PitUniverseMembershipRow[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO pit_universe_membership (
          as_of_quarter, code, track, adv20_krw, market_cap, is_delisted
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(as_of_quarter, code) DO NOTHING
      `);
      let inserted = 0;
      for (const r of rows) {
        const q = r.asOfQuarter.trim().toUpperCase();
        if (!QUARTER_RE.test(q)) {
          throw new Error(`asOfQuarter 형식이 올바르지 않습니다('${r.asOfQuarter}').`);
        }
        if (r.track !== 'krx_stock_s' && r.track !== 'krx_etf_e') {
          throw new Error(`허용되지 않는 트랙입니다('${String(r.track)}').`);
        }
        const code = normalizeSymbolCode(r.code, 'universe.code');
        const info = stmt.run(
          q,
          code,
          r.track,
          normalizeFiniteOrNull(r.adv20Krw),
          normalizeFiniteOrNull(r.marketCap),
          r.isDelisted ? 1 : 0,
        );
        inserted += Number(info.changes ?? 0);
      }
      return inserted;
    });
  }

  /**
   * `pit_universe_membership` 테이블 전체를 초기화·교체한다(전체 재구축 전용 유틸리티).
   * - 부분 기간(`--from`) 수집이나 부분 실패 보존이 필요한 일반 수집 파이프라인에서는 `replaceScopedUniverseMembership`을 사용한다.
   */
  replaceAllUniverseMembership(rows: readonly PitUniverseMembershipRow[]): number {
    return this.runInTransaction(() => {
      this.db.exec(`DELETE FROM pit_universe_membership;`);
      if (rows.length === 0) return 0;
      const stmt = this.db.prepare(`
        INSERT INTO pit_universe_membership (
          as_of_quarter, code, track, adv20_krw, market_cap, is_delisted
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      let count = 0;
      for (const r of rows) {
        const q = r.asOfQuarter.trim().toUpperCase();
        if (!QUARTER_RE.test(q)) {
          throw new Error(`asOfQuarter 형식이 올바르지 않습니다('${r.asOfQuarter}').`);
        }
        if (r.track !== 'krx_stock_s' && r.track !== 'krx_etf_e') {
          throw new Error(`허용되지 않는 트랙입니다('${String(r.track)}').`);
        }
        const code = normalizeSymbolCode(r.code, 'universe.code');
        stmt.run(
          q,
          code,
          r.track,
          normalizeFiniteOrNull(r.adv20Krw),
          normalizeFiniteOrNull(r.marketCap),
          r.isDelisted ? 1 : 0,
        );
        count += 1;
      }
      return count;
    });
  }

  /** `warehouse_collection_runs` 이력을 조회한다. */
  queryCollectionRuns(filter?: {
    runId?: string;
    sourceName?: WarehouseCollectionSource;
    status?: WarehouseCollectionStatus;
  }): WarehouseCollectionRunRecord[] {
    this.assertOpen();
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.runId) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter?.sourceName) {
      clauses.push('source_name = ?');
      params.push(filter.sourceName);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT id, run_id, source_name, code, from_date, to_date,
                status, rows_written, reason, summary_json, started_at, finished_at
         FROM warehouse_collection_runs
         ${whereSql}
         ORDER BY id ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      runId: String(r.run_id),
      sourceName: r.source_name as WarehouseCollectionSource,
      code: typeof r.code === 'string' ? r.code : null,
      fromDate: typeof r.from_date === 'string' ? r.from_date : null,
      toDate: typeof r.to_date === 'string' ? r.to_date : null,
      status: r.status as WarehouseCollectionStatus,
      rowsWritten: Number(r.rows_written),
      reason: typeof r.reason === 'string' ? r.reason : null,
      summaryJson: typeof r.summary_json === 'string' ? r.summary_json : null,
      startedAt: String(r.started_at),
      finishedAt: String(r.finished_at),
    }));
  }

  /**
   * 7개 PIT 데이터 테이블의 정규 정렬 스트림에 대한 결정론적 SHA-256 `datasetDigest`를 계산한다.
   * - 적재 순서나 실행 시각(`warehouse_collection_runs`)에 무관하게, 7개 PIT 테이블의 논리 내용이 동일하면
   *   항상 동일한 64자 hex 해시를 반환한다.
   * - `stmt.iterate()` 스트리밍 해싱으로 수십만~백만 행에서도 O(1) 메모리를 유지한다.
   */
  computeDatasetDigest(): string {
    this.assertOpen();
    const hash = createHash('sha256');
    hash.update('alpha-warehouse-digest-v1\n');

    const tableQueries: ReadonlyArray<{
      name: string;
      sql: string;
      cols: readonly string[];
    }> = [
      {
        name: 'pit_universe_membership',
        sql: `SELECT as_of_quarter, code, track, adv20_krw, market_cap, is_delisted
              FROM pit_universe_membership
              ORDER BY as_of_quarter ASC, code ASC`,
        cols: ['as_of_quarter', 'code', 'track', 'adv20_krw', 'market_cap', 'is_delisted'],
      },
      {
        name: 'pit_daily_bars_dual',
        sql: `SELECT code, date, raw_o, raw_h, raw_l, raw_c, raw_v,
                     adj_o, adj_h, adj_l, adj_c, adj_v, adj_factor, halted, source
              FROM pit_daily_bars_dual
              ORDER BY code ASC, date ASC`,
        cols: [
          'code',
          'date',
          'raw_o',
          'raw_h',
          'raw_l',
          'raw_c',
          'raw_v',
          'adj_o',
          'adj_h',
          'adj_l',
          'adj_c',
          'adj_v',
          'adj_factor',
          'halted',
          'source',
        ],
      },
      {
        name: 'pit_investor_flows',
        sql: `SELECT code, date, foreign_net_krw, inst_net_krw, pension_net_krw,
                     retail_net_krw, program_net_krw, foreign_exhaust_pct, source
              FROM pit_investor_flows
              ORDER BY code ASC, date ASC`,
        cols: [
          'code',
          'date',
          'foreign_net_krw',
          'inst_net_krw',
          'pension_net_krw',
          'retail_net_krw',
          'program_net_krw',
          'foreign_exhaust_pct',
          'source',
        ],
      },
      {
        name: 'pit_fundamentals',
        sql: `SELECT code, filing_date, fiscal_period, per, pbr, roe, eps_growth, revenue_growth, source
              FROM pit_fundamentals
              ORDER BY code ASC, filing_date ASC, fiscal_period ASC`,
        cols: [
          'code',
          'filing_date',
          'fiscal_period',
          'per',
          'pbr',
          'roe',
          'eps_growth',
          'revenue_growth',
          'source',
        ],
      },
      {
        name: 'pit_macro_daily',
        sql: `SELECT series_id, date, available_date, value, source
              FROM pit_macro_daily
              ORDER BY series_id ASC, date ASC`,
        cols: ['series_id', 'date', 'available_date', 'value', 'source'],
      },
      {
        name: 'pit_etf_graph',
        sql: `SELECT as_of_date, etf_code, constituent_code, weight, source
              FROM pit_etf_graph
              ORDER BY as_of_date ASC, etf_code ASC, constituent_code ASC`,
        cols: ['as_of_date', 'etf_code', 'constituent_code', 'weight', 'source'],
      },
      {
        name: 'pit_microstructure_daily',
        sql: `SELECT code, date, open30_ret, vwap_dev, cttr_mean, obi_close,
                     buy_volume_ratio, tick_count, orderbook_sample_count
              FROM pit_microstructure_daily
              WHERE tick_count > 0
              ORDER BY code ASC, date ASC`,
        cols: [
          'code',
          'date',
          'open30_ret',
          'vwap_dev',
          'cttr_mean',
          'obi_close',
          'buy_volume_ratio',
          'tick_count',
          'orderbook_sample_count',
        ],
      },
    ];

    for (const tq of tableQueries) {
      hash.update(`#table:${tq.name}\n`);
      const stmt = this.db.prepare(tq.sql);
      for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
        const lineParts: string[] = [];
        for (const col of tq.cols) {
          lineParts.push(canonicalDigestScalar(row[col]));
        }
        hash.update(lineParts.join('|'));
        hash.update('\n');
      }
    }

    return hash.digest('hex');
  }

  private querySingleTableStat(
    tableName: string,
    keyCol: string,
    dateOrRangeCol: string,
  ): WarehouseTableStat {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt,
                COUNT(DISTINCT ${keyCol}) AS distinct_keys,
                MIN(${dateOrRangeCol}) AS min_val,
                MAX(${dateOrRangeCol}) AS max_val
         FROM ${tableName}`,
      )
      .get() as Record<string, unknown>;
    return {
      rowCount: Number(row.cnt ?? 0),
      distinctKeys: Number(row.distinct_keys ?? 0),
      minDateOrKey: typeof row.min_val === 'string' ? row.min_val : null,
      maxDateOrKey: typeof row.max_val === 'string' ? row.max_val : null,
    };
  }

  /**
   * 웨어하우스 전체 통계(7개 PIT 테이블 행 수·고유 종목/시리즈 수·일자 범위·트랙 S/E/상폐 종목 수·파일 크기·`datasetDigest`)를 반환한다.
   */
  getWarehouseStats(): AlphaWarehouseStats {
    this.assertOpen();
    let fileSizeBytes: number | null = null;
    if (this.dbPath !== ':memory:' && existsSync(this.dbPath)) {
      try {
        // WAL 체크포인트를 시도하되 읽기 전용 모드에서의 실패는 무시
        this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // readOnly 오픈 시 무시
      }
      let totalBytes = statSync(this.dbPath).size;
      for (const suffix of ['-wal', '-shm'] as const) {
        if (existsSync(`${this.dbPath}${suffix}`)) {
          totalBytes += statSync(`${this.dbPath}${suffix}`).size;
        }
      }
      fileSizeBytes = totalBytes;
    }

    const uniCounts = this.db
      .prepare(
        `SELECT
           COUNT(DISTINCT code) AS total_codes,
           COUNT(DISTINCT CASE WHEN track = 'krx_stock_s' THEN code END) AS track_s_codes,
           COUNT(DISTINCT CASE WHEN track = 'krx_etf_e' THEN code END) AS track_e_codes,
           COUNT(DISTINCT CASE WHEN is_delisted = 1 THEN code END) AS delisted_codes
         FROM pit_universe_membership`,
      )
      .get() as Record<string, unknown>;

    const quarterRows = this.db
      .prepare(`SELECT DISTINCT as_of_quarter FROM pit_universe_membership ORDER BY as_of_quarter ASC`)
      .all() as Array<{ as_of_quarter?: unknown }>;

    const runTotalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM warehouse_collection_runs`)
      .get() as { cnt?: unknown };

    const bySourceStatus = this.db
      .prepare(
        `SELECT source_name, status, COUNT(*) AS cnt, COALESCE(SUM(rows_written), 0) AS rows_sum
         FROM warehouse_collection_runs
         GROUP BY source_name, status
         ORDER BY source_name ASC, status ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    const recentReasons = this.db
      .prepare(
        `SELECT source_name, status, reason, COUNT(*) AS cnt
         FROM warehouse_collection_runs
         WHERE reason IS NOT NULL AND reason != ''
         GROUP BY source_name, status, reason
         ORDER BY cnt DESC, source_name ASC
         LIMIT 25`,
      )
      .all() as Array<Record<string, unknown>>;

    return {
      dbPath: this.dbPath,
      fileSizeBytes,
      datasetDigest: this.computeDatasetDigest(),
      universe: {
        totalDistinctCodes: Number(uniCounts.total_codes ?? 0),
        trackSDistinctCodes: Number(uniCounts.track_s_codes ?? 0),
        trackEDistinctCodes: Number(uniCounts.track_e_codes ?? 0),
        delistedDistinctCodes: Number(uniCounts.delisted_codes ?? 0),
        quarters: quarterRows.map((r) => String(r.as_of_quarter)),
      },
      tables: {
        pit_universe_membership: this.querySingleTableStat(
          'pit_universe_membership',
          'code',
          'as_of_quarter',
        ),
        pit_daily_bars_dual: this.querySingleTableStat('pit_daily_bars_dual', 'code', 'date'),
        pit_investor_flows: this.querySingleTableStat('pit_investor_flows', 'code', 'date'),
        pit_fundamentals: this.querySingleTableStat('pit_fundamentals', 'code', 'filing_date'),
        pit_macro_daily: this.querySingleTableStat('pit_macro_daily', 'series_id', 'date'),
        pit_etf_graph: this.querySingleTableStat('pit_etf_graph', 'etf_code', 'as_of_date'),
        pit_microstructure_daily: this.querySingleTableStat(
          'pit_microstructure_daily',
          'code',
          'date',
        ),
      },
      collectionRuns: {
        totalRuns: Number(runTotalRow.cnt ?? 0),
        bySourceAndStatus: bySourceStatus.map((r) => ({
          sourceName: String(r.source_name),
          status: String(r.status),
          count: Number(r.cnt),
          rowsWrittenSum: Number(r.rows_sum),
        })),
        recentReasons: recentReasons.map((r) => ({
          sourceName: String(r.source_name),
          status: String(r.status),
          reason: String(r.reason),
          count: Number(r.cnt),
        })),
      },
    };
  }
}
