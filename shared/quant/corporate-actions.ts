/**
 * 독립 기업행위(corporate_action_factors) 순수 수학 · `as-of` 누적 조정계수 · 권리락 기준가 · 교차검증 모듈.
 * - 외부 I/O 0 · Node 내장 모듈은 `node:crypto` 단독 허용 · Node 24 네이티브 erasable TS 호환.
 * - 순환 유도 금지: 시세 비율(`adjusted` 대비 `raw` 나눗셈)로 조정계수를 역산하는 로직이 단 1줄도 존재하지 않는다.
 * - Look-Ahead 차단: `announceDate <= asOf` 및 미대체(`supersedesEventId`) 조건을 만족하는 이벤트 중
 *   `tradeDate < exDate <= asOf` 구간 가격 조정 이벤트(`cash_dividend` 제외)만 `(exDate, eventId)` 순서로
 *   `BigInt` 기약분수로 누적한 뒤 최종 단계에서만 유한 양수 `number`로 변환한다.
 */
import { createHash } from 'node:crypto';
import { roundToKrxTick } from './friction.ts';
import type { OrderSide } from './types.ts';

/** 기업행위 조정계수 도출·교차검증 표준 규칙 버전. */
export const CORPORATE_ACTION_RULE_VERSION = 'krx-ca-asof-v1';

/** KIS 원주가×조정계수 대 수정주가 교차검증 기본 허용 상대오차(0.1%). */
export const CORPORATE_ACTION_CROSS_CHECK_REL_TOL = 1e-3;

/** 허용 기업행위 유형 9종. */
export const CORPORATE_ACTION_EVENT_TYPES = [
  'split',
  'reverse_split',
  'bonus_issue',
  'rights_issue',
  'stock_dividend',
  'capital_reduction',
  'merger',
  'spinoff',
  'cash_dividend',
] as const;

export type CorporateActionEventType = (typeof CORPORATE_ACTION_EVENT_TYPES)[number];

/** 허용 공시·원천 출처 종류 4종. */
export const CORPORATE_ACTION_SOURCE_KINDS = ['dart', 'kind', 'ksd', 'manual'] as const;

export type CorporateActionSourceKind = (typeof CORPORATE_ACTION_SOURCE_KINDS)[number];

/** 기업행위 원장 버전 상태 3종. */
export const CORPORATE_ACTION_LEDGER_STATUSES = ['draft', 'verified', 'rejected'] as const;

export type CorporateActionLedgerStatus = (typeof CORPORATE_ACTION_LEDGER_STATUSES)[number];

/** 원주가·기업행위·브로커 실체결 대조 구조화 진단 사유 코드 11종. */
export const RAW_EXECUTION_DIAGNOSTIC_CODES = [
  'LEDGER_MISSING',
  'LEDGER_UNVERIFIED',
  'LEDGER_INTEGRITY_ERROR',
  'COVERAGE_INCOMPLETE',
  'FACTOR_MISMATCH',
  'EX_DATE_BASE_UNRESOLVED',
  'UNIT_MIXED',
  'PRICE_BOUNDS_OR_TICK_VIOLATION',
  'RAW_BAR_MISSING',
  'BROKER_EXECUTION_MISSING',
  'VERIFIED_OK',
] as const;

export type RawExecutionDiagnosticCode = (typeof RAW_EXECUTION_DIAGNOSTIC_CODES)[number];

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(CORPORATE_ACTION_EVENT_TYPES);
const SOURCE_KIND_SET: ReadonlySet<string> = new Set(CORPORATE_ACTION_SOURCE_KINDS);
const LEDGER_STATUS_SET: ReadonlySet<string> = new Set(CORPORATE_ACTION_LEDGER_STATUSES);

const SIX_DIGIT_CODE_RE = /^\d{6}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const YMD_DATE_RE = /^\d{8}$/;
const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const SAFE_RULE_VERSION_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const FORBIDDEN_EVENT_ID_CHARS_RE = /(\.\.|[/\\]|^[a-zA-Z]+:\/\/|[;$`|&<>()\r\n\0\s])/;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PUBLIC_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const RESERVED_OR_LOCAL_TLDS: ReadonlySet<string> = new Set([
  'localhost',
  'local',
  'internal',
  'invalid',
  'test',
  'example',
  'home',
  'lan',
]);

/** 2022~2026 공식 KRX 평일 휴장일(MMDD) 무의존성 스냅샷 (`shared/krx-calendar.ts`와 1:1 패리티 검증). */
const CORPORATE_ACTION_KRX_MIN_YEAR = 2022;
const CORPORATE_ACTION_KRX_MAX_YEAR = 2026;
const CORPORATE_ACTION_KRX_HOLIDAYS_BY_YEAR: Readonly<Record<number, ReadonlySet<string>>> =
  Object.freeze({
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
    2026: new Set(
      '0101 0216 0217 0218 0302 0501 0505 0525 0603 0717 0817 0924 0925 1005 1009 1225 1231'.split(
        ' ',
      ),
    ),
  });

/**
 * 호스트 로캘(`localeCompare`)과 무관한 UTF-16 코드유닛 결정론 문자열 비교기.
 */
export function compareAsciiLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 비밀값·토큰·계좌번호 패턴 정규식(에러 메시지에 원문 에코 금지). */
const SECRET_OR_ACCOUNT_QUERY_RE =
  /(?:^|[?&;/#])(?:app_?key|app_?secret|api_?key|access_?token|refresh_?token|id_?token|auth_?token|secret|token|password|passwd|pwd|bearer|authorization|cano|acnt_prdt_cd)\s*[=:]/i;
const JWT_LIKE_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
const INFISICAL_TOKEN_RE = /\bst\.[a-z0-9._-]{16,}/i;
const KIS_ACCOUNT_DASH_RE = /\b\d{8}-\d{2}\b/;

/** 불변 기업행위 원장 단일 이벤트 레코드. */
export interface CorporateActionEventRecord {
  eventId: string;
  code: string;
  eventType: CorporateActionEventType;
  /** 공시일 (`YYYY-MM-DD`, KST). */
  announceDate: string;
  /** 권리락·분할 기준일 (`YYYY-MM-DD`, KST). */
  exDate: string;
  /** 기준가·과거 원주가 승수 분자 (양의 정수, 예: 1:50 액면분할 시 1). */
  ratioNum: number;
  /** 기준가·과거 원주가 승수 분모 (양의 정수, 예: 1:50 액면분할 시 50). */
  ratioDen: number;
  /** 거래소 공시 명시 기준가 (선택, 양수 KRX 호가 정렬 값). */
  exBasePrice?: number | null;
  /** 공시 참조 전일 원주가 종가 (선택, 양수). */
  prevCloseRef?: number | null;
  /** 주당 현금배당액 (선택, 0 이상). */
  cashAmount?: number | null;
  sourceKind: CorporateActionSourceKind;
  /** 오프라인 출처 메타 URL (`https://` 전용, 자격증명 금지, 자동 fetch 미실행). */
  sourceUrl: string;
  /** 출처 공시 원문 정규화 64자리 소문자 SHA-256 해시. */
  sourceDocSha256: string;
  ruleVersion: string;
  /** 정정·취소 대상 선행 이벤트 ID (선택). */
  supersedesEventId?: string | null;
  ledgerVersion?: number;
  recordedAt?: string;
}

/** 종목별 기업행위 큐레이션 완료 구간 메타데이터. */
export interface CorporateActionSymbolCoverage {
  code: string;
  /** 커버리지 시작일 (`YYYY-MM-DD`, 포함). */
  fromDate: string;
  /** 커버리지 종료일 (`YYYY-MM-DD`, 포함). */
  toDate: string;
}

/** 원장 버전별 커버리지 명세. */
export interface CorporateActionLedgerCoverage {
  symbols: CorporateActionSymbolCoverage[];
}

/** 승격 후보 증거 및 아티팩트 해시에 고정되는 원장 버전 핀. */
export interface CorporateActionLedgerPin {
  ledgerVersion: number | null;
  eventsSha256: string | null;
  ruleVersion: string;
  asOf: string | null;
}

/** `ex_date` 기준가 단일 지점 보정 감사 항목. */
export interface RawExecutionBasePriceAuditEntry {
  date: string;
  code: string;
  originalPrevRawClose: number;
  effectiveBasePrice: number;
  basePriceSource: 'raw' | 'ex_date_adjusted';
  appliedEventIds: string[];
}

/** 표본별 원주가 실행 대조 실패 진단 항목. */
export interface RawExecutionSampleFailureEntry {
  date: string;
  code: string;
  side: OrderSide;
  qty: number;
  reasonCode: Exclude<RawExecutionDiagnosticCode, 'VERIFIED_OK'>;
  detail: string;
}

/** 승격 심사 및 원주가 실행 검증기가 반환하는 구조화 진단 리포트. */
export interface RawExecutionDiagnostics {
  status: RawExecutionDiagnosticCode;
  reasonCodes: RawExecutionDiagnosticCode[];
  passed: boolean;
  asOf: string | null;
  ledgerVersion: number | null;
  eventsSha256: string | null;
  ruleVersion: string;
  evalTradeCount: number;
  requiredSamples: number;
  checkedSamples: number;
  basePriceAdjustments: RawExecutionBasePriceAuditEntry[];
  sampleFailures: RawExecutionSampleFailureEntry[];
  message: string;
}

/** `as-of` 누적 조정계수 도출 입력. */
export interface DeriveAdjustmentFactorInput {
  events: readonly CorporateActionEventRecord[];
  code: string;
  tradeDate: string;
  asOf: string;
  /** 저장소/임포트 엄격 검증 기본값 `false`(순수 함수 단위에서 지연 공시 테스트 허용, 원장 검증기는 `true` 강제). */
  enforceAnnounceLeExDate?: boolean;
}

/** `as-of` 누적 조정계수 도출 결과. */
export interface DerivedAdjustmentFactorResult {
  code: string;
  tradeDate: string;
  asOf: string;
  factor: number;
  /** 정확 기약분수 분자 (`gcd` 기약화 완료 양의 `bigint`). */
  ratioNum: bigint;
  /** 정확 기약분수 분모 (`gcd` 기약화 완료 양의 `bigint`). */
  ratioDen: bigint;
  appliedEventIds: string[];
  ignoredCashDividendEventIds: string[];
}

/** `ex_date` 당일 가격제한 기준가 계산 입력. */
export interface ComputeExDateBasePriceInput {
  events: readonly CorporateActionEventRecord[];
  code: string;
  tradeDate: string;
  asOf?: string;
  prevRawClose: number;
  isEtf: boolean;
  enforceAnnounceLeExDate?: boolean;
}

/** `ex_date` 당일 가격제한 기준가 계산 결과. */
export type ExDateBasePriceResult =
  | {
      ok: true;
      code: string;
      tradeDate: string;
      asOf: string;
      originalPrevRawClose: number;
      effectiveBasePrice: number;
      basePriceSource: 'raw' | 'ex_date_adjusted';
      appliedEventIds: string[];
    }
  | {
      ok: false;
      reasonCode: 'EX_DATE_BASE_UNRESOLVED';
      code: string;
      tradeDate: string;
      asOf: string;
      originalPrevRawClose: number;
      detail: string;
    };

/** 단일 거래일의 관측 원주가·수정주가 종가 쌍. */
export interface CorporateActionPriceObservation {
  date: string;
  rawClose: number;
  adjustedClose: number;
}

/** 종목별 교차검증 입력 시계열. */
export interface CrossCheckSymbolInput {
  code: string;
  observations: readonly CorporateActionPriceObservation[];
}

/** KIS `raw`/`adjusted` 교차검증 입력. */
export interface CrossCheckCorporateActionsInput {
  events: readonly CorporateActionEventRecord[];
  asOf: string;
  symbols: readonly CrossCheckSymbolInput[];
  tolerance?: number;
}

/** 교차검증이 탐지한 누락·불일치 이벤트 후보(원장 자동 수정 금지). */
export interface CorporateActionMismatchCandidate {
  code: string;
  date: string;
  rawClose: number;
  adjustedClose: number;
  derivedFactor: number;
  expectedAdjustedClose: number;
  relativeError: number;
  appliedEventIds: string[];
  candidateHint: 'MISSING_OR_MISMATCHED_CORPORATE_ACTION_EVENT';
}

/** 종목별 교차검증 집계 요약. */
export interface CorporateActionSymbolCrossCheckSummary {
  code: string;
  checkedDays: number;
  matchedDays: number;
  mismatchDays: number;
  maxRelativeError: number;
  firstMismatchDate: string | null;
  lastMismatchDate: string | null;
  passed: boolean;
}

/** 전체 교차검증 리포트. */
export interface CorporateActionCrossCheckReport {
  ruleVersion: string;
  asOf: string;
  tolerance: number;
  passed: boolean;
  totalCheckedDays: number;
  totalMismatchDays: number;
  symbolSummaries: CorporateActionSymbolCrossCheckSummary[];
  mismatchCandidates: CorporateActionMismatchCandidate[];
}

function daysInGregorianMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2: {
      const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      return isLeap ? 29 : 28;
    }
    default:
      return 0;
  }
}

/**
 * `YYYY-MM-DD` 문자열이 실제 유효한 그레고리력 달력일인지 순수 정수 연산으로 판정한다.
 */
export function isValidIsoCalendarDate(raw: string): boolean {
  if (typeof raw !== 'string' || !ISO_DATE_RE.test(raw)) return false;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (!Number.isInteger(year) || year < 1900 || year > 2999) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  const maxDay = daysInGregorianMonth(year, month);
  return Number.isInteger(day) && day >= 1 && day <= maxDay;
}

/**
 * `YYYY-MM-DD` 또는 `YYYYMMDD` 문자열을 검증하여 정규 `YYYY-MM-DD` 형식으로 변환한다.
 */
export function normalizeToIsoDate(raw: string, fieldName = 'date'): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim()) {
    throw new Error(`${fieldName} 필드는 공백 없는 날짜 문자열이어야 합니다.`);
  }
  const iso = YMD_DATE_RE.test(raw)
    ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    : raw;
  if (!isValidIsoCalendarDate(iso)) {
    throw new Error(`${fieldName} 필드('${raw}')가 유효한 달력일(YYYY-MM-DD)이 아닙니다.`);
  }
  return iso;
}

/**
 * 엄격히 `YYYY-MM-DD` 형식인 달력일만 허용하고 검증한다(원장 저장/임포트용).
 */
export function assertStrictIsoCalendarDate(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string' || !isValidIsoCalendarDate(raw)) {
    throw new Error(`${fieldName} 필드는 유효한 YYYY-MM-DD 달력일이어야 합니다.`);
  }
  return raw;
}

function gregorianDayOfWeek(year: number, month: number, day: number): number {
  // Sakamoto 알고리즘: 0 = 일요일, 1 = 월요일, ..., 6 = 토요일
  const offsets = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  const y = month < 3 ? year - 1 : year;
  return (y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + offsets[month - 1]! + day) % 7;
}

/**
 * 기업행위 `exDate`가 유효한 평일이자(2022~2026 커버 연도일 경우) 공식 KRX 개장 거래일인지 판정한다.
 */
export function checkCorporateActionKrxTradingDay(rawDate: string): {
  valid: boolean;
  reason?: 'INVALID_DATE' | 'WEEKEND' | 'KRX_HOLIDAY';
} {
  let iso: string;
  try {
    iso = normalizeToIsoDate(rawDate, 'exDate');
  } catch {
    return { valid: false, reason: 'INVALID_DATE' };
  }
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  const dow = gregorianDayOfWeek(year, month, day);
  if (dow === 0 || dow === 6) {
    return { valid: false, reason: 'WEEKEND' };
  }
  if (year >= CORPORATE_ACTION_KRX_MIN_YEAR && year <= CORPORATE_ACTION_KRX_MAX_YEAR) {
    const mmdd = `${iso.slice(5, 7)}${iso.slice(8, 10)}`;
    const holidays = CORPORATE_ACTION_KRX_HOLIDAYS_BY_YEAR[year];
    if (holidays?.has(mmdd)) {
      return { valid: false, reason: 'KRX_HOLIDAY' };
    }
  }
  return { valid: true };
}

/**
 * 지정 일자가 기업행위 `exDate`로 허용되는 KRX 평일 거래일인지 불리언으로 반환한다.
 */
export function isCorporateActionKrxTradingDay(rawDate: string): boolean {
  return checkCorporateActionKrxTradingDay(rawDate).valid;
}

/**
 * 6자리 숫자 종목코드(`005930` 등)를 검증한다.
 */
export function assertCorporateActionSymbolCode(raw: unknown, fieldName = 'code'): string {
  if (typeof raw !== 'string' || !SIX_DIGIT_CODE_RE.test(raw)) {
    throw new Error(`${fieldName} 필드는 6자리 숫자 종목코드여야 합니다.`);
  }
  return raw;
}

/**
 * 문자열 내 비밀값·인증 토큰·계좌번호 패턴 포함 여부를 검사한다.
 */
export function containsForbiddenSecretPattern(value: string): boolean {
  if (SECRET_OR_ACCOUNT_QUERY_RE.test(value)) return true;
  if (JWT_LIKE_RE.test(value)) return true;
  if (INFISICAL_TOKEN_RE.test(value)) return true;
  if (KIS_ACCOUNT_DASH_RE.test(value)) return true;
  return false;
}

/**
 * 오프라인 공시 출처 메타데이터 `sourceUrl`을 엄격 검증한다.
 * - 오직 `https://` 프로토콜만 허용(`http:`, `file:`, `javascript:`, `data:` 전면 차단).
 * - `username`/`password`(userinfo, 빈 `@` 포함), 비표준 포트 명시, 로컬/IP 리터럴, 비밀값·토큰·계좌번호 패턴 전면 차단.
 * - 원격 네트워크 호출은 절대 수행하지 않는다.
 */
export function validateCorporateActionSourceUrl(raw: unknown, fieldName = 'sourceUrl'): string {
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} 필드는 문자열이어야 합니다.`);
  }
  if (
    raw.length < 12 ||
    raw.length > 2048 ||
    raw !== raw.trim() ||
    /[\s\0-\x1f\x7f]/.test(raw)
  ) {
    throw new Error(`${fieldName} 길이가 부적절하거나 공백·제어문자가 포함되어 있습니다.`);
  }
  if (containsForbiddenSecretPattern(raw)) {
    throw new Error(`${fieldName}에 금지된 비밀값·토큰·계좌번호 패턴이 감지되었습니다.`);
  }
  if (!raw.startsWith('https://')) {
    throw new Error(`${fieldName}은 오직 https:// 프로토콜만 허용됩니다.`);
  }

  const afterScheme = raw.slice('https://'.length);
  const authorityEndIdx = afterScheme.search(/[/?#]/);
  const authority = authorityEndIdx >= 0 ? afterScheme.slice(0, authorityEndIdx) : afterScheme;
  if (authority.length === 0 || authority.includes('@')) {
    throw new Error(`${fieldName}에 자격증명(userinfo '@') 또는 빈 호스트는 허용되지 않습니다.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${fieldName} URL 구문이 올바르지 않습니다.`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`${fieldName}은 오직 https: 프로토콜만 허용됩니다.`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${fieldName}에 사용자명·비밀번호를 포함할 수 없습니다.`);
  }
  if (parsed.port !== '') {
    throw new Error(`${fieldName}에 명시적 포트 번호를 지정할 수 없습니다.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host.length === 0 ||
    host.length > 253 ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    host.startsWith('[') ||
    host.endsWith(']') ||
    host.includes(':')
  ) {
    throw new Error(`${fieldName} 호스트는 유효한 공개 도메인이어야 합니다.`);
  }
  const labels = host.split('.');
  if (labels.length < 2 || labels.some((label) => !DOMAIN_LABEL_RE.test(label))) {
    throw new Error(`${fieldName} 호스트는 유효한 공개 도메인이어야 합니다.`);
  }
  const tld = labels[labels.length - 1]!;
  if (
    /^\d+$/.test(tld) ||
    !PUBLIC_TLD_RE.test(tld) ||
    host === 'localhost' ||
    RESERVED_OR_LOCAL_TLDS.has(tld)
  ) {
    throw new Error(`${fieldName} 호스트는 유효한 공개 도메인이어야 합니다.`);
  }
  return raw;
}

/**
 * `ruleVersion` 필드를 엄격 검증한다(`typeof === 'string'`, 안전 식별자 문자셋, 비밀값 패턴 차단).
 */
export function validateCorporateActionRuleVersion(
  raw: unknown,
  fieldName = 'ruleVersion',
): string {
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} 필드는 문자열이어야 합니다.`);
  }
  if (
    raw.length === 0 ||
    raw.length > 64 ||
    raw !== raw.trim() ||
    !SAFE_RULE_VERSION_RE.test(raw) ||
    FORBIDDEN_EVENT_ID_CHARS_RE.test(raw) ||
    containsForbiddenSecretPattern(raw)
  ) {
    throw new Error(`${fieldName} 형식이 올바르지 않거나 금지된 패턴이 포함되어 있습니다.`);
  }
  return raw;
}

/**
 * 결정론 이벤트 ID를 생성한다(`eventId` 미지정 시 멱등 키 기반 도출).
 */
export function deriveDeterministicCorporateActionEventId(input: {
  code: string;
  exDate: string;
  eventType: CorporateActionEventType;
  sourceDocSha256: string;
}): string {
  const cleanEx = input.exDate.replaceAll('-', '');
  return `ca-${input.code}-${cleanEx}-${input.eventType}-${input.sourceDocSha256.slice(0, 12)}`;
}

/**
 * 기업행위 원장 상태 문자열을 검증한다.
 */
export function isCorporateActionLedgerStatus(value: unknown): value is CorporateActionLedgerStatus {
  return typeof value === 'string' && LEDGER_STATUS_SET.has(value);
}

/**
 * 단일 `CorporateActionEventRecord`의 모든 스키마·범위·해시·URL 불변식을 검증한다.
 */
export function validateCorporateActionEvent(
  event: CorporateActionEventRecord,
  options: { enforceAnnounceLeExDate?: boolean } = {},
): void {
  const enforceOrder = options.enforceAnnounceLeExDate ?? true;
  if (!event || typeof event !== 'object') {
    throw new Error('유효한 기업행위 이벤트 객체가 아닙니다.');
  }
  if (
    typeof event.eventId !== 'string' ||
    !SAFE_EVENT_ID_RE.test(event.eventId) ||
    FORBIDDEN_EVENT_ID_CHARS_RE.test(event.eventId) ||
    containsForbiddenSecretPattern(event.eventId)
  ) {
    throw new Error('eventId 형식이 올바르지 않거나 금지된 패턴이 포함되어 있습니다.');
  }
  assertCorporateActionSymbolCode(event.code, 'code');
  if (typeof event.eventType !== 'string' || !EVENT_TYPE_SET.has(event.eventType)) {
    throw new Error(`허용되지 않는 eventType('${String(event.eventType)}')입니다.`);
  }
  const announceDate = assertStrictIsoCalendarDate(event.announceDate, 'announceDate');
  const exDate = assertStrictIsoCalendarDate(event.exDate, 'exDate');
  if (enforceOrder && announceDate > exDate) {
    throw new Error(`announceDate(${announceDate})는 exDate(${exDate}) 이전이거나 같아야 합니다.`);
  }
  if (!Number.isSafeInteger(event.ratioNum) || event.ratioNum <= 0) {
    throw new Error('ratioNum은 1 이상의 유한 정수여야 합니다.');
  }
  if (!Number.isSafeInteger(event.ratioDen) || event.ratioDen <= 0) {
    throw new Error('ratioDen은 1 이상의 유한 정수여야 합니다.');
  }
  if (event.exBasePrice !== undefined && event.exBasePrice !== null) {
    if (typeof event.exBasePrice !== 'number' || !Number.isFinite(event.exBasePrice) || event.exBasePrice <= 0) {
      throw new Error('exBasePrice는 양의 유한 실수여야 합니다.');
    }
  }
  if (event.prevCloseRef !== undefined && event.prevCloseRef !== null) {
    if (typeof event.prevCloseRef !== 'number' || !Number.isFinite(event.prevCloseRef) || event.prevCloseRef <= 0) {
      throw new Error('prevCloseRef는 양의 유한 실수여야 합니다.');
    }
  }
  if (event.cashAmount !== undefined && event.cashAmount !== null) {
    if (typeof event.cashAmount !== 'number' || !Number.isFinite(event.cashAmount) || event.cashAmount < 0) {
      throw new Error('cashAmount는 0 이상의 유한 실수여야 합니다.');
    }
  }
  if (typeof event.sourceKind !== 'string' || !SOURCE_KIND_SET.has(event.sourceKind)) {
    throw new Error(`허용되지 않는 sourceKind('${String(event.sourceKind)}')입니다.`);
  }
  validateCorporateActionSourceUrl(event.sourceUrl, 'sourceUrl');
  if (typeof event.sourceDocSha256 !== 'string' || !SHA256_LOWER_HEX_RE.test(event.sourceDocSha256)) {
    throw new Error('sourceDocSha256은 64자리 소문자 16진수 SHA-256 해시여야 합니다.');
  }
  validateCorporateActionRuleVersion(event.ruleVersion, 'ruleVersion');
  if (event.supersedesEventId !== undefined && event.supersedesEventId !== null) {
    if (
      typeof event.supersedesEventId !== 'string' ||
      !SAFE_EVENT_ID_RE.test(event.supersedesEventId) ||
      FORBIDDEN_EVENT_ID_CHARS_RE.test(event.supersedesEventId) ||
      containsForbiddenSecretPattern(event.supersedesEventId)
    ) {
      throw new Error('supersedesEventId 형식이 올바르지 않습니다.');
    }
    if (event.supersedesEventId === event.eventId) {
      throw new Error('supersedesEventId는 자기 자신(eventId)을 참조할 수 없습니다.');
    }
  }
}

/**
 * 두 `BigInt`의 최대공약수(유클리드 호제법)를 반환한다.
 */
export function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x === 0n ? 1n : x;
}

const MAX_EXACT_MANTISSA_BIGINT = 9_007_199_254_740_991n;
const NORMAL_MANTISSA_TOP_BOUND = 1n << 53n;

function bitLengthPositiveBigInt(v: bigint): number {
  return v.toString(2).length;
}

/**
 * 양수/음이 아닌 `BigInt` 나눗셈(`n / d`)을 IEEE-754 최근접 짝수 반올림(round-half-to-even)으로 정확히 계산한다.
 */
function roundBigIntDivNearestEven(n: bigint, d: bigint): bigint {
  const q = n / d;
  const r = n % d;
  const twiceR = r << 1n;
  if (twiceR > d) return q + 1n;
  if (twiceR < d) return q;
  return (q & 1n) === 1n ? q + 1n : q;
}

/**
 * 기약 `BigInt` 양수 분수(`num / den`)를 이중 반올림 없이 IEEE-754 binary64 최근접 짝수 반올림 유한 양수 `number`로 변환한다.
 * - 정규화 구간(`[-1022, 1023]`)은 53비트 가수에 대해 정확히 1회 최근접 짝수 반올림한다.
 * - 서브노멀 구간(`[-1075, -1023]`)은 `(num << 1074n) / den`을 최근접 짝수 반올림하여 `Number(ulps) * Number.MIN_VALUE`로 정확 변환한다.
 * - 실제 IEEE-754 오버플로(`Infinity`) 또는 언더플로(`ulps === 0n`, 즉 `0`)인 경우에만 예외를 발생시킨다.
 */
export function positiveBigIntFractionToNumber(num: bigint, den: bigint): number {
  if (num <= 0n || den <= 0n) {
    throw new Error('조정계수 분자·분모는 모두 양수여야 합니다.');
  }
  if (num === den) return 1;

  if (num <= MAX_EXACT_MANTISSA_BIGINT && den <= MAX_EXACT_MANTISSA_BIGINT) {
    const direct = Number(num) / Number(den);
    if (!Number.isFinite(direct) || direct <= 0) {
      throw new Error(`유효하지 않은 조정계수 산출값(${String(direct)})입니다.`);
    }
    return direct;
  }

  const numBits = bitLengthPositiveBigInt(num);
  const denBits = bitLengthPositiveBigInt(den);
  let exp2 = numBits - denBits;
  if (exp2 >= 0) {
    if (num < den << BigInt(exp2)) {
      exp2 -= 1;
    }
  } else if (num << BigInt(-exp2) < den) {
    exp2 -= 1;
  }

  // 정확히 2^exp2 <= num / den < 2^(exp2 + 1)
  if (exp2 >= 1024) {
    throw new Error('조정계수 분수 산출값이 IEEE-754 최대 유한 범위를 초과했습니다(오버플로).');
  }
  if (exp2 < -1075) {
    throw new Error('조정계수 분수 산출값이 IEEE-754 최소 양수 범위 미만입니다(언더플로).');
  }

  // 서브노멀 구간 (num / den < 2^-1022): 최소 양자 단위 2^-1074(Number.MIN_VALUE) 기준 단일 반올림
  if (exp2 < -1022) {
    const ulps = roundBigIntDivNearestEven(num << 1074n, den);
    if (ulps <= 0n) {
      throw new Error('조정계수 분수 산출값이 IEEE-754 최소 양수 범위 미만입니다(언더플로).');
    }
    const subnormalVal = Number(ulps) * Number.MIN_VALUE;
    if (!Number.isFinite(subnormalVal) || subnormalVal <= 0) {
      throw new Error(`유효하지 않은 조정계수 산출값(${String(subnormalVal)})입니다.`);
    }
    return subnormalVal;
  }

  // 정규화 구간 (-1022 <= exp2 <= 1023): 53비트 유효숫자 단일 최근접 짝수 반올림
  const shift = 52 - exp2;
  const sig =
    shift >= 0
      ? roundBigIntDivNearestEven(num << BigInt(shift), den)
      : roundBigIntDivNearestEven(num, den << BigInt(-shift));

  if (exp2 === 1023 && sig >= NORMAL_MANTISSA_TOP_BOUND) {
    throw new Error('조정계수 분수 산출값이 IEEE-754 최대 유한 범위를 초과했습니다(오버플로).');
  }

  let value = Number(sig);
  let remExp = exp2 - 52;
  while (remExp > 0) {
    const step = Math.min(512, remExp);
    value *= 2 ** step;
    remExp -= step;
  }
  while (remExp < 0) {
    const step = Math.max(-512, remExp);
    value *= 2 ** step;
    remExp -= step;
  }

  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`유효하지 않은 조정계수 산출값(${String(value)})입니다.`);
  }
  return value;
}

function compareEventsDeterministic(
  a: CorporateActionEventRecord,
  b: CorporateActionEventRecord,
): number {
  return (
    compareAsciiLex(a.code, b.code) ||
    compareAsciiLex(a.exDate, b.exDate) ||
    compareAsciiLex(a.eventId, b.eventId)
  );
}

/**
 * 전체 원장 이벤트 목록에서 `supersedesEventId` 무결성과 `announceDate <= asOf` 조건을 평가해
 * 활성(미대체) 이벤트 목록을 `(code, exDate, eventId)` 결정론 순서로 반환한다.
 */
export function resolveActiveCorporateActionEvents(
  events: readonly CorporateActionEventRecord[],
  options: {
    asOf?: string;
    code?: string;
    enforceAnnounceLeExDate?: boolean;
  } = {},
): CorporateActionEventRecord[] {
  if (!Array.isArray(events)) {
    throw new Error('events는 배열이어야 합니다.');
  }
  const asOfIso =
    options.asOf !== undefined ? normalizeToIsoDate(options.asOf, 'asOf') : undefined;
  const targetCode =
    options.code !== undefined ? assertCorporateActionSymbolCode(options.code, 'code') : undefined;
  const enforceAnnounceLeExDate = options.enforceAnnounceLeExDate ?? false;

  const byId = new Map<string, CorporateActionEventRecord>();
  const supersededByTarget = new Map<string, string>();

  for (const ev of events) {
    validateCorporateActionEvent(ev, { enforceAnnounceLeExDate });
    if (byId.has(ev.eventId)) {
      throw new Error(`중복된 eventId('${ev.eventId}')가 원장 입력에 존재합니다.`);
    }
    byId.set(ev.eventId, ev);
  }

  // 전체 체인 무결성(존재 여부 · 동일 종목 · 중복 대체 금지 · 순환 참조 금지) 검증
  for (const ev of events) {
    const supId = ev.supersedesEventId ?? null;
    if (supId === null) continue;
    const target = byId.get(supId);
    if (!target) {
      throw new Error(
        `이벤트('${ev.eventId}')의 supersedesEventId('${supId}') 대상이 존재하지 않습니다.`,
      );
    }
    if (target.code !== ev.code) {
      throw new Error(
        `이벤트('${ev.eventId}', code=${ev.code})가 다른 종목('${target.code}') 이벤트를 대체할 수 없습니다.`,
      );
    }
    if (compareAsciiLex(ev.announceDate, target.announceDate) < 0) {
      throw new Error(
        `정정 이벤트('${ev.eventId}', announceDate=${ev.announceDate})는 선행 이벤트('${target.eventId}', announceDate=${target.announceDate})보다 이른 공시일을 가질 수 없습니다.`,
      );
    }
    const priorSuperseder = supersededByTarget.get(supId);
    if (priorSuperseder !== undefined && priorSuperseder !== ev.eventId) {
      throw new Error(
        `동일 이벤트('${supId}')를 복수의 이벤트('${priorSuperseder}', '${ev.eventId}')가 중복 대체할 수 없습니다.`,
      );
    }
    supersededByTarget.set(supId, ev.eventId);
  }

  for (const ev of events) {
    const visited = new Set<string>([ev.eventId]);
    let cursor = ev.supersedesEventId ?? null;
    while (cursor !== null) {
      if (visited.has(cursor)) {
        throw new Error(`supersedesEventId 체인에서 순환 참조('${cursor}')가 감지되었습니다.`);
      }
      visited.add(cursor);
      cursor = byId.get(cursor)?.supersedesEventId ?? null;
    }
  }

  // asOf 기준 가시 이벤트(announceDate <= asOf) 필터링 후, 가시 이벤트 내부에서 대체된 항목만 제외
  const visible = events.filter((ev) => {
    if (targetCode !== undefined && ev.code !== targetCode) return false;
    if (asOfIso !== undefined && ev.announceDate > asOfIso) return false;
    return true;
  });

  const supersededIdsAsOf = new Set<string>();
  for (const ev of visible) {
    if (ev.supersedesEventId) {
      supersededIdsAsOf.add(ev.supersedesEventId);
    }
  }

  return visible
    .filter((ev) => !supersededIdsAsOf.has(ev.eventId))
    .sort(compareEventsDeterministic);
}

/**
 * 원장의 전체 append-only 기업행위 이벤트 집합(활성 + `supersedesEventId`로 가려진 선행 이벤트 전부 포함)에 대해
 * 체인 무결성을 검증한 뒤 UTF-16 코드유닛 `(code, exDate, eventId)` 결정론 순서로 정렬해
 * 정규 JSON 문자열과 64자리 소문자 SHA-256 해시(`events_sha256`)를 계산한다.
 * - 정정으로 대체된 과거 선행 이벤트의 필드 변조까지 과거 `as-of` 무결성 보호를 위해 100% 해시에 고정한다.
 */
export function computeCorporateActionEventsSha256(
  events: readonly CorporateActionEventRecord[],
  options: { asOf?: string; enforceAnnounceLeExDate?: boolean } = {},
): {
  canonical: string;
  sha256: string;
  activeCount: number;
} {
  const asOfIso =
    options.asOf !== undefined ? normalizeToIsoDate(options.asOf, 'asOf') : undefined;
  const active = resolveActiveCorporateActionEvents(events, {
    asOf: asOfIso,
    enforceAnnounceLeExDate: options.enforceAnnounceLeExDate ?? true,
  });

  const allAppendOnlyEvents = (
    asOfIso !== undefined
      ? events.filter((ev) => compareAsciiLex(ev.announceDate, asOfIso) <= 0)
      : [...events]
  ).sort(compareEventsDeterministic);

  const normalizedPayload = allAppendOnlyEvents.map((ev) => ({
    announceDate: ev.announceDate,
    cashAmount: ev.cashAmount ?? null,
    code: ev.code,
    eventId: ev.eventId,
    eventType: ev.eventType,
    exBasePrice: ev.exBasePrice ?? null,
    exDate: ev.exDate,
    prevCloseRef: ev.prevCloseRef ?? null,
    ratioDen: ev.ratioDen,
    ratioNum: ev.ratioNum,
    ruleVersion: ev.ruleVersion,
    sourceDocSha256: ev.sourceDocSha256,
    sourceKind: ev.sourceKind,
    sourceUrl: ev.sourceUrl,
    supersedesEventId: ev.supersedesEventId ?? null,
  }));

  const canonical = JSON.stringify(normalizedPayload);
  const sha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return {
    canonical,
    sha256,
    activeCount: active.length,
  };
}

/**
 * 특정 종목(`code`)과 거래일(`tradeDate`), 기준 시점(`asOf`)에 대한 결정론 누적 조정계수를 도출한다.
 * - `announceDate <= asOf` 이고 `asOf` 기준 미대체인 이벤트 중 `tradeDate < exDate <= asOf` 구간만 반영한다.
 * - `cash_dividend`(현금배당)는 가격 조정계수 누적에서 제외하여 `factor = 1`로 분리한다.
 * - `tradeDate >= exDate` 또는 적용 대상 이벤트가 없으면 정확히 `factor = 1`을 반환한다.
 */
export function deriveAsOfAdjustmentFactor(
  input: DeriveAdjustmentFactorInput,
): DerivedAdjustmentFactorResult {
  const code = assertCorporateActionSymbolCode(input.code, 'code');
  const tradeDateIso = normalizeToIsoDate(input.tradeDate, 'tradeDate');
  const asOfIso = normalizeToIsoDate(input.asOf, 'asOf');

  const activeForCode = resolveActiveCorporateActionEvents(input.events, {
    asOf: asOfIso,
    code,
    enforceAnnounceLeExDate: input.enforceAnnounceLeExDate ?? false,
  });

  const inWindow = activeForCode.filter(
    (ev) => tradeDateIso < ev.exDate && ev.exDate <= asOfIso,
  );

  const ignoredCashDividendEventIds: string[] = [];
  const appliedEventIds: string[] = [];
  let accNum = 1n;
  let accDen = 1n;

  for (const ev of inWindow) {
    if (ev.eventType === 'cash_dividend') {
      ignoredCashDividendEventIds.push(ev.eventId);
      continue;
    }
    const nextNum = accNum * BigInt(ev.ratioNum);
    const nextDen = accDen * BigInt(ev.ratioDen);
    const g = gcdBigInt(nextNum, nextDen);
    accNum = nextNum / g;
    accDen = nextDen / g;
    appliedEventIds.push(ev.eventId);
  }

  const factor = positiveBigIntFractionToNumber(accNum, accDen);
  return {
    code,
    tradeDate: tradeDateIso,
    asOf: asOfIso,
    factor,
    ratioNum: accNum,
    ratioDen: accDen,
    appliedEventIds,
    ignoredCashDividendEventIds,
  };
}

/**
 * 스칼라 편의 래퍼: `deriveAsOfAdjustmentFactor`의 유한 양수 `factor`만 반환한다.
 */
export function computeAsOfAdjustmentFactor(
  events: readonly CorporateActionEventRecord[],
  code: string,
  tradeDate: string,
  asOf: string,
): number {
  return deriveAsOfAdjustmentFactor({ events, code, tradeDate, asOf }).factor;
}

/**
 * 거래일(`tradeDate`) 당일에 권리락·액면분할 등 가격 조정 이벤트(`exDate === tradeDate`)가 존재할 때
 * KRX ±30% 상하한가 판정에 사용할 기준가를 결정론으로 산출한다.
 * - 원장에 유효한 `exBasePrice`가 명시되어 있으면 우선 사용한다.
 * - `exBasePrice`가 없으면 `prevRawClose`에 당일 이벤트 누적 비율(`ratioNum / ratioDen`)을 적용한 뒤
 *   KRX 호가단위(`roundToKrxTick(..., 'nearest')`)로 결정론 유도한다.
 * - 전일 종가 불량, `prevCloseRef` 불일치, 복수 이벤트 간 `exBasePrice` 충돌/호가 미정렬 등 유도 불가 시
 *   `EX_DATE_BASE_UNRESOLVED`로 즉시 Fail-Closed 반환한다.
 */
export function computeExDateBasePrice(
  input: ComputeExDateBasePriceInput,
): ExDateBasePriceResult {
  const code = assertCorporateActionSymbolCode(input.code, 'code');
  const tradeDateIso = normalizeToIsoDate(input.tradeDate, 'tradeDate');
  const asOfIso =
    input.asOf !== undefined ? normalizeToIsoDate(input.asOf, 'asOf') : tradeDateIso;
  const prevRawClose = input.prevRawClose;

  if (typeof input.isEtf !== 'boolean') {
    return {
      ok: false,
      reasonCode: 'EX_DATE_BASE_UNRESOLVED',
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      detail: 'isEtf 불리언 구분값이 누락되었습니다.',
    };
  }

  if (typeof prevRawClose !== 'number' || !Number.isFinite(prevRawClose) || prevRawClose <= 0) {
    return {
      ok: false,
      reasonCode: 'EX_DATE_BASE_UNRESOLVED',
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      detail: `전일 원주가 종가(${String(prevRawClose)})가 유효한 양수가 아닙니다.`,
    };
  }

  let activeForCode: CorporateActionEventRecord[];
  try {
    activeForCode = resolveActiveCorporateActionEvents(input.events, {
      asOf: asOfIso,
      code,
      enforceAnnounceLeExDate: input.enforceAnnounceLeExDate ?? false,
    });
  } catch (err) {
    return {
      ok: false,
      reasonCode: 'EX_DATE_BASE_UNRESOLVED',
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      detail: `원장 이벤트 무결성 오류: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const sameDayPriceEvents = activeForCode.filter(
    (ev) => ev.exDate === tradeDateIso && ev.eventType !== 'cash_dividend',
  );

  if (sameDayPriceEvents.length === 0) {
    return {
      ok: true,
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      effectiveBasePrice: prevRawClose,
      basePriceSource: 'raw',
      appliedEventIds: [],
    };
  }

  for (const ev of sameDayPriceEvents) {
    if (ev.prevCloseRef !== undefined && ev.prevCloseRef !== null) {
      if (Math.abs(ev.prevCloseRef - prevRawClose) > 1e-6) {
        return {
          ok: false,
          reasonCode: 'EX_DATE_BASE_UNRESOLVED',
          code,
          tradeDate: tradeDateIso,
          asOf: asOfIso,
          originalPrevRawClose: prevRawClose,
          detail: `이벤트('${ev.eventId}')의 prevCloseRef(${ev.prevCloseRef})가 관측 전일종가(${prevRawClose})와 일치하지 않습니다.`,
        };
      }
    }
  }

  const explicitBaseEvents = sameDayPriceEvents.filter(
    (ev) => ev.exBasePrice !== undefined && ev.exBasePrice !== null,
  );
  if (explicitBaseEvents.length > 0) {
    if (explicitBaseEvents.length !== sameDayPriceEvents.length) {
      return {
        ok: false,
        reasonCode: 'EX_DATE_BASE_UNRESOLVED',
        code,
        tradeDate: tradeDateIso,
        asOf: asOfIso,
        originalPrevRawClose: prevRawClose,
        detail: '동일 ex_date 복수 이벤트 중 일부만 exBasePrice를 명시하여 기준가가 모호합니다.',
      };
    }

    const firstExplicit = explicitBaseEvents[0]!.exBasePrice!;
    for (let i = 1; i < explicitBaseEvents.length; i++) {
      const candidate = explicitBaseEvents[i]!.exBasePrice!;
      if (Math.abs(candidate - firstExplicit) > 1e-9) {
        return {
          ok: false,
          reasonCode: 'EX_DATE_BASE_UNRESOLVED',
          code,
          tradeDate: tradeDateIso,
          asOf: asOfIso,
          originalPrevRawClose: prevRawClose,
          detail: '동일 ex_date 복수 이벤트 간 명시된 exBasePrice가 서로 충돌합니다.',
        };
      }
    }

    const alignedExplicit = roundToKrxTick(firstExplicit, input.isEtf, 'nearest');
    if (firstExplicit < 1 || Math.abs(firstExplicit - alignedExplicit) > 1e-9) {
      return {
        ok: false,
        reasonCode: 'EX_DATE_BASE_UNRESOLVED',
        code,
        tradeDate: tradeDateIso,
        asOf: asOfIso,
        originalPrevRawClose: prevRawClose,
        detail: `명시된 exBasePrice(${firstExplicit})가 KRX 호가단위에 정렬되어 있지 않거나 최소 호가(1원) 미만입니다.`,
      };
    }

    return {
      ok: true,
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      effectiveBasePrice: firstExplicit,
      basePriceSource: 'ex_date_adjusted',
      appliedEventIds: sameDayPriceEvents.map((e) => e.eventId),
    };
  }

  let accNum = 1n;
  let accDen = 1n;
  const appliedEventIds: string[] = [];
  for (const ev of sameDayPriceEvents) {
    const nextNum = accNum * BigInt(ev.ratioNum);
    const nextDen = accDen * BigInt(ev.ratioDen);
    const g = gcdBigInt(nextNum, nextDen);
    accNum = nextNum / g;
    accDen = nextDen / g;
    appliedEventIds.push(ev.eventId);
  }

  // 1:1 취소 대체 등으로 순비율이 정확히 1인 경우 원본 전일 종가 유지
  if (accNum === accDen) {
    return {
      ok: true,
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      effectiveBasePrice: prevRawClose,
      basePriceSource: 'raw',
      appliedEventIds: [],
    };
  }

  let ratio: number;
  try {
    ratio = positiveBigIntFractionToNumber(accNum, accDen);
  } catch (err) {
    return {
      ok: false,
      reasonCode: 'EX_DATE_BASE_UNRESOLVED',
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const theoretical = prevRawClose * ratio;
  if (!Number.isFinite(theoretical) || theoretical < 1) {
    return {
      ok: false,
      reasonCode: 'EX_DATE_BASE_UNRESOLVED',
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      detail: `이론 권리락 기준가(${String(theoretical)})가 최소 호가(1원) 미만이거나 비유한입니다.`,
    };
  }

  const effectiveBasePrice = roundToKrxTick(theoretical, input.isEtf, 'nearest');
  if (
    !Number.isFinite(effectiveBasePrice) ||
    effectiveBasePrice < 1 ||
    Math.abs(effectiveBasePrice - roundToKrxTick(effectiveBasePrice, input.isEtf, 'nearest')) > 1e-9
  ) {
    return {
      ok: false,
      reasonCode: 'EX_DATE_BASE_UNRESOLVED',
      code,
      tradeDate: tradeDateIso,
      asOf: asOfIso,
      originalPrevRawClose: prevRawClose,
      detail: '유도된 기준가가 KRX 호가단위 정렬 조건을 만족하지 못했습니다.',
    };
  }

  return {
    ok: true,
    code,
    tradeDate: tradeDateIso,
    asOf: asOfIso,
    originalPrevRawClose: prevRawClose,
    effectiveBasePrice,
    basePriceSource: 'ex_date_adjusted',
    appliedEventIds,
  };
}

/**
 * 종목과 `[tradeDate, asOf]` 전체 평가 창이 원장 커버리지(`symbols`)에 완전히 포함되는지 판정한다.
 * - `toDate < asOf`인 경우 `(toDate, asOf]` 구간에 미큐레이션 기업행위가 누락될 수 있으므로 즉시 `false`를 반환한다.
 */
export function isCorporateActionCoverageSatisfied(
  coverage: CorporateActionLedgerCoverage | null | undefined,
  code: string,
  tradeDate: string,
  asOf: string = tradeDate,
): boolean {
  if (!coverage || !Array.isArray(coverage.symbols)) return false;
  const cleanCode = assertCorporateActionSymbolCode(code, 'code');
  const tradeDateIso = normalizeToIsoDate(tradeDate, 'tradeDate');
  const asOfIso = normalizeToIsoDate(asOf, 'asOf');
  if (compareAsciiLex(tradeDateIso, asOfIso) > 0) {
    return false;
  }
  for (const item of coverage.symbols) {
    if (
      item &&
      item.code === cleanCode &&
      isValidIsoCalendarDate(item.fromDate) &&
      isValidIsoCalendarDate(item.toDate) &&
      compareAsciiLex(item.fromDate, item.toDate) <= 0 &&
      compareAsciiLex(item.fromDate, tradeDateIso) <= 0 &&
      compareAsciiLex(asOfIso, item.toDate) <= 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 관측 `rawClose` × 원장 도출 `derivedFactor` 대 `adjustedClose` 정합성(기본 상대오차 `1e-3`)을
 * 비교하여 읽기 전용 교차검증 리포트를 생성한다.
 * - 불일치 거래일은 `MISSING_OR_MISMATCHED_CORPORATE_ACTION_EVENT` 후보로만 보고하며,
 *   원장 이벤트를 절대 자동 생성·수정하지 않는다.
 * - 관측치가 0건이면 거짓 통과 방지를 위해 `passed: false`를 반환한다.
 */
export function crossCheckCorporateActionFactors(
  input: CrossCheckCorporateActionsInput,
): CorporateActionCrossCheckReport {
  const asOfIso = normalizeToIsoDate(input.asOf, 'asOf');
  const tolerance = input.tolerance ?? CORPORATE_ACTION_CROSS_CHECK_REL_TOL;
  if (!Number.isFinite(tolerance) || tolerance <= 0 || tolerance > 0.05) {
    throw new Error('tolerance는 (0, 0.05] 범위의 양수여야 합니다.');
  }
  if (!Array.isArray(input.symbols)) {
    throw new Error('symbols 배열이 필요합니다.');
  }

  // 원장 무결성 선검증(입력 배열 변이 0건)
  resolveActiveCorporateActionEvents(input.events, {
    asOf: asOfIso,
    enforceAnnounceLeExDate: false,
  });

  const symbolSummaries: CorporateActionSymbolCrossCheckSummary[] = [];
  const mismatchCandidates: CorporateActionMismatchCandidate[] = [];
  let totalCheckedDays = 0;
  let totalMismatchDays = 0;

  const sortedSymbols = [...input.symbols].sort((a, b) => compareAsciiLex(a.code, b.code));
  for (const sym of sortedSymbols) {
    const code = assertCorporateActionSymbolCode(sym.code, 'symbols[].code');
    if (!Array.isArray(sym.observations)) {
      throw new Error(`종목(${code})의 observations 배열이 필요합니다.`);
    }

    const sortedObs = sym.observations
      .map((obs: CorporateActionPriceObservation, idx: number) => {
        if (!obs || typeof obs !== 'object') {
          throw new Error(`종목(${code}) observations[${idx}]가 유효한 객체가 아닙니다.`);
        }
        const dateIso = normalizeToIsoDate(obs.date, `observations[${idx}].date`);
        if (compareAsciiLex(dateIso, asOfIso) > 0) {
          throw new Error(
            `종목(${code}) 관측일(${dateIso})은 기준 시점 asOf(${asOfIso}) 이전이거나 같아야 합니다.`,
          );
        }
        if (
          typeof obs.rawClose !== 'number' ||
          !Number.isFinite(obs.rawClose) ||
          obs.rawClose <= 0 ||
          typeof obs.adjustedClose !== 'number' ||
          !Number.isFinite(obs.adjustedClose) ||
          obs.adjustedClose <= 0
        ) {
          throw new Error(
            `종목(${code}) ${dateIso}의 rawClose/adjustedClose는 양의 유한 실수여야 합니다.`,
          );
        }
        return {
          dateIso,
          rawClose: obs.rawClose,
          adjustedClose: obs.adjustedClose,
        };
      })
      .sort(
        (
          a: { dateIso: string; rawClose: number; adjustedClose: number },
          b: { dateIso: string; rawClose: number; adjustedClose: number },
        ) => compareAsciiLex(a.dateIso, b.dateIso),
      );

    const seenDates = new Set<string>();
    let matchedDays = 0;
    let mismatchDays = 0;
    let maxRelativeError = 0;
    let firstMismatchDate: string | null = null;
    let lastMismatchDate: string | null = null;

    for (const obs of sortedObs) {
      if (seenDates.has(obs.dateIso)) {
        throw new Error(`종목(${code})에 중복 관측 거래일('${obs.dateIso}')이 포함되어 있습니다.`);
      }
      seenDates.add(obs.dateIso);

      const derived = deriveAsOfAdjustmentFactor({
        events: input.events,
        code,
        tradeDate: obs.dateIso,
        asOf: asOfIso,
        enforceAnnounceLeExDate: false,
      });

      const expectedAdjustedClose = obs.rawClose * derived.factor;
      const relativeError =
        Math.abs(expectedAdjustedClose - obs.adjustedClose) / Math.max(1, obs.adjustedClose);

      if (relativeError > maxRelativeError) {
        maxRelativeError = relativeError;
      }

      if (relativeError <= tolerance) {
        matchedDays += 1;
      } else {
        mismatchDays += 1;
        if (firstMismatchDate === null) firstMismatchDate = obs.dateIso;
        lastMismatchDate = obs.dateIso;
        mismatchCandidates.push({
          code,
          date: obs.dateIso,
          rawClose: obs.rawClose,
          adjustedClose: obs.adjustedClose,
          derivedFactor: derived.factor,
          expectedAdjustedClose,
          relativeError,
          appliedEventIds: derived.appliedEventIds,
          candidateHint: 'MISSING_OR_MISMATCHED_CORPORATE_ACTION_EVENT',
        });
      }
    }

    const checkedDays = sortedObs.length;
    totalCheckedDays += checkedDays;
    totalMismatchDays += mismatchDays;

    symbolSummaries.push({
      code,
      checkedDays,
      matchedDays,
      mismatchDays,
      maxRelativeError,
      firstMismatchDate,
      lastMismatchDate,
      passed: checkedDays > 0 && mismatchDays === 0,
    });
  }

  return {
    ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    asOf: asOfIso,
    tolerance,
    passed:
      totalCheckedDays > 0 &&
      totalMismatchDays === 0 &&
      symbolSummaries.every((s) => s.passed),
    totalCheckedDays,
    totalMismatchDays,
    symbolSummaries,
    mismatchCandidates,
  };
}
