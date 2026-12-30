import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ConnectionState, ConnectionFailure, KisQuote, KisBar, KisOrderbook, KisOrderbookLevel, KisIntraday, KisIntradayBar, BrokerOrder, PaperOrder } from '../shared/model.ts';
import { authenticationStatus, disconnectedConnection, freshness, QUOTE_REFRESH_MS } from '../shared/status.ts';
import { dailyInput, INTRADAY_REFRESH_MS, MARKET_REFRESH_MS, marketDate, masterCodeSchema, ORDERBOOK_REFRESH_MS, type DailyInput, type DailyPrice } from '../shared/market-data.ts';
import { codeSchema } from '../shared/contracts.ts';
import { sharedMicrostructureAggregator, toKstIsoDate } from './microstructure-aggregator.ts';
import { isoDay, resolveSessionNotice } from '../shared/krx-calendar.ts';
import { exchangeNotice, krxHours, type ExchangeNotice } from '../shared/trading-policy.ts';
import {
  redactSensitive as redactSharedSensitive,
  redactSensitiveValue,
  sliceCodePointSafe,
} from './redact.ts';
import {
  KIS_IPC_TOKEN_COOLDOWN_MS,
  KIS_IPC_TOKEN_EXPIRY_SKEW_MS,
  KisIpcCoordinator,
  KisIpcLockHeldTimeoutError,
  KisIpcLowPriorityRejectedError,
  KisIpcSecurityError,
  KisIpcSlotWaitTimeoutError,
  KisIpcTokenCooldownError,
  KisIpcUnavailableError,
  MAX_KIS_IPC_TOKEN_TTL_MS,
  resolveKisIpcConfig,
  type KisIpcCoordinatorOptions,
  type KisIpcPacingTicket,
  type KisIpcWarningEvent,
  type KisTokenIssueRight,
  type KisValidSharedTokenHit,
} from './kis-ipc.ts';

/**
 * 환경변수 `KRX_EXCHANGE_NOTICE`를 파싱·검증해 반환한다(미설정 시 `undefined`, 형식·도메인 불일치 시 예외).
 */
export function configuredExchangeNotice(): ExchangeNotice | undefined {
  const raw = process.env.KRX_EXCHANGE_NOTICE;
  if (raw === undefined) return undefined;
  try {
    return exchangeNotice.parse(JSON.parse(raw));
  } catch {
    throw Error('KRX_EXCHANGE_NOTICE의 날짜·세션 시각·공식 출처를 확인하세요.');
  }
}

/**
 * 스키마 검증·런타임 조회에서 예외 전파 없이 유효한 `KRX_EXCHANGE_NOTICE`만 안전하게 반환한다.
 */
export function safeConfiguredExchangeNotice(): ExchangeNotice | undefined {
  const raw = process.env.KRX_EXCHANGE_NOTICE;
  if (!raw) return undefined;
  try {
    const parsed = exchangeNotice.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 서버 전 경로(`MarketData` · `Realtime` · `PaperBroker` · `PaperAutopilot` · `trading-plans`)가 공유하는
 * 단일 공지 우선순위 해결기(`explicit > UI timingPolicy.exchangeNotice > KRX_EXCHANGE_NOTICE > 내장 sessions`).
 */
export function resolveEffectiveExchangeNotice(
  day: string,
  options: {
    explicit?: ExchangeNotice;
    policyNotice?: ExchangeNotice;
    envNotice?: ExchangeNotice;
  } = {},
): ExchangeNotice | undefined {
  return resolveSessionNotice(
    day,
    options.explicit,
    options.policyNotice,
    options.envNotice ?? safeConfiguredExchangeNotice(),
  );
}

const BASE = 'https://openapivts.koreainvestment.com:29443';
export const PAPER_KIS_REST_ORIGIN = BASE;
export const APPROVAL_COOLDOWN_MS = 60_000;
export const APPROVAL_DAILY_LIMIT = 20;
/** `VTTC0081R` 일별 주문·체결 연속조회 최대 페이지 상한(초과 시 불완전 조회로 즉시 실패 처리). */
export const MAX_DAILY_ORDER_PAGES = 50;

/**
 * KIS REST 요청 URL이 공식 모의투자(VTS) 도메인 또는 명시적 로컬 루프백(`127.0.0.1`·`localhost`)인지 검증한다.
 * 실전 도메인이나 비허용 호스트가 감지되면 즉시 예외를 던진다.
 */
export function assertPaperKisRestEndpoint(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('유효하지 않은 KIS REST 엔드포인트 URL입니다.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('KIS REST 엔드포인트에 URL 자격증명을 포함할 수 없습니다.');
  }
  const isOfficialPaper =
    parsed.protocol === 'https:' &&
    parsed.hostname === 'openapivts.koreainvestment.com' &&
    parsed.port === '29443';
  const isLoopbackTest =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    parsed.port !== '';
  if (!isOfficialPaper && !isLoopbackTest) {
    throw new Error('실전 KIS REST 도메인 또는 비허용 호스트는 모의 전용 시스템에서 사용할 수 없습니다.');
  }
  return parsed.origin;
}

/**
 * KIS API 호출 시 실전 거래 TR(`TTTC*` 등) 주입을 원천 차단하고 모의/시세 TR만 허용한다.
 */
export function assertPaperKisTrId(trId: string): string {
  const normalized = trId.trim();
  if (/^TTTC/i.test(normalized)) {
    throw new Error(`실전 KIS 거래 TR(${normalized})은 모의 전용 시스템에서 절대 사용할 수 없습니다.`);
  }
  if (!/^(?:VTTC|FHKST)[A-Z0-9]+$/.test(normalized)) {
    throw new Error('허용되지 않은 KIS TR ID입니다(모의 VTTC* · 시세 FHKST* 전용).');
  }
  return normalized;
}
const amount = z.string().regex(/^\d+(\.\d+)?$/).transform(Number).refine(Number.isFinite);
/**
 * item:570 PR-A2: 부호 허용 선택 숫자 파서(`prvs_rcdl_excc_amt`·`nxdy_excc_amt` 전용).
 * 당일 매수 체결로 음수(`"-150000"`)가 반환될 수 있으므로 비음수 `amount` 파서를 재사용하지 않는다.
 * 누락·빈 문자열·비숫자·비유한 값은 잔고 조회 전체를 실패시키지 않고 `undefined`로 안전 강등한다.
 * @param raw KIS 원시 필드 값
 * @returns 유한 숫자 또는 `undefined`
 */
export function parseSignedOptionalAmount(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * KIS 시세·수급 응답의 부호 허용 실수 필드를 Fail-Safe 정규화한다(빈 문자열·누락·비수치 시 `null`).
 * @param raw KIS 응답 원시 값
 * @returns 유한 숫자(`-0`은 `0`으로 정규화) 또는 `null`
 */
export function parseKisNullableFloat(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return Object.is(raw, -0) ? 0 : raw;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return null;
  return Object.is(value, -0) ? 0 : value;
}

function parseKisNullableNonNegativeFloat(raw: unknown): number | null {
  const value = parseKisNullableFloat(raw);
  return value !== null && value >= 0 ? value : null;
}

function parseKisNullablePositiveFloat(raw: unknown): number | null {
  const value = parseKisNullableFloat(raw);
  return value !== null && value > 0 ? value : null;
}

/**
 * KIS 시세·수급 응답의 부호 허용 정수 수량 필드를 Fail-Safe 정규화한다(빈 문자열·누락·비정수 시 `null`).
 * @param raw KIS 응답 원시 값
 * @returns 안전 정수(`-0`은 `0`으로 정규화) 또는 `null`
 */
export function parseKisNullableSignedInt(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return null;
    return Object.is(raw, -0) ? 0 : raw;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return null;
  return Object.is(value, -0) ? 0 : value;
}

/** KIS 국내주식 종목별 투자자 일별 매매동향 읽기 전용 엔드포인트 및 TR ID (`FHKST01010900`). */
export const INVESTOR_DAILY_FLOW_ENDPOINT = '/uapi/domestic-stock/v1/quotations/inquire-investor';
export const INVESTOR_DAILY_FLOW_TR_ID = 'FHKST01010900';

/**
 * KIS `FHKST01010900` (`inquire-investor`, 종목별 투자자 일별 매매동향) 정규화 레코드.
 * - 수량(`*NetBuyQty`)은 **주** 단위 부호 정수(`null` = 결측/비수치).
 * - 거래대금(`*NetBuyAmount`)은 KIS `*_ntby_tr_pbmn` 원문 수치(공식 명세 기준 **백만 원** 단위, 무배율 보존).
 */
export interface KisInvestorDailyFlowRow {
  /** 6자리 종목코드 (예: `'005930'`, `'00088K'`) */
  code: string;
  /** 영업일 ISO 포맷 (`YYYY-MM-DD`, KST) */
  date: string;
  /** KIS 원문 영업일 (`stck_bsop_date`, `YYYYMMDD`) */
  bsopDate: string;
  /** 당일 종가 (`stck_clpr`, 원; 존재 시) */
  close: number | null;
  /** 외국인 순매수 수량 (`frgn_ntby_qty`, 주) */
  foreignNetBuyQty: number | null;
  /** 기관계 순매수 수량 (`orgn_ntby_qty`, 주) */
  instNetBuyQty: number | null;
  /** 개인 순매수 수량 (`prsn_ntby_qty`, 주) */
  retailNetBuyQty: number | null;
  /** 외국인 순매수 거래대금 원문 (`frgn_ntby_tr_pbmn`, 백만 원 단위 원문) */
  foreignNetBuyAmount: number | null;
  /** 기관계 순매수 거래대금 원문 (`orgn_ntby_tr_pbmn`, 백만 원 단위 원문) */
  instNetBuyAmount: number | null;
  /** 개인 순매수 거래대금 원문 (`prsn_ntby_tr_pbmn`, 백만 원 단위 원문) */
  retailNetBuyAmount: number | null;
  /** 프로그램 순매수 수량 (`pgtr_ntby_qty`, 응답 포함 시, 주) */
  programNetBuyQty: number | null;
  /** 프로그램 순매수 거래대금 원문 (`pgtr_ntby_tr_pbmn`, 응답 포함 시) */
  programNetBuyAmount: number | null;
  /** 연기금 등 순매수 수량 (`pnsn_ntby_qty` / `ntmn_ntby_qty`, 응답 포함 시, 주) */
  pensionNetBuyQty: number | null;
  /** 연기금 등 순매수 거래대금 원문 (`pnsn_ntby_tr_pbmn` / `ntmn_ntby_tr_pbmn`, 응답 포함 시) */
  pensionNetBuyAmount: number | null;
}

/**
 * `FHKST01010900` 투자자별 일별 매매동향 조회 판별 결과 타입.
 * KIS VTS 모의 서버에서 TR 제한·미지원·오류 또는 빈 스텁 응답을 반환할 경우,
 * 후속 수집기(`collect-alpha-warehouse.ts`)가 KRX 공개 어댑터로 자동 폴백할 수 있도록 명시적 실패 판별치를 반환한다.
 */
export type KisInvestorDailyFlowsResult =
  | {
      ok: true;
      rows: KisInvestorDailyFlowRow[];
      source: 'kis';
    }
  | {
      ok: false;
      fallbackRecommended: true;
      reason: string;
      msgCd?: string;
    };

export interface KisInvestorDailyFlowsOptions {
  signal?: AbortSignal;
  marketDivCode?: 'J';
}
const signedOptionalAmount = z.unknown().transform(parseSignedOptionalAmount).optional();
const brokerId = z.string().regex(/^\d{1,10}$/).refine(value => Number(value) > 0);
const organizationId = z.string().regex(/^\d{1,5}$/).refine(value => Number(value) > 0);
const balanceSchema = z.object({
  rt_cd: z.literal('0'),
  output1: z.array(z.object({ pdno: z.string(), prdt_name: z.string(), hldg_qty: amount, ord_psbl_qty: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()).optional().catch(undefined), pchs_avg_pric: amount, prpr: z.union([amount, z.literal(''), z.null()]).optional().transform(value => typeof value === 'number' && value > 0 ? value : null) })),
  output2: z.array(z.object({ dnca_tot_amt: amount, tot_evlu_amt: amount, prvs_rcdl_excc_amt: signedOptionalAmount, nxdy_excc_amt: signedOptionalAmount })).min(1),
  ctx_area_fk100: z.string().optional(), ctx_area_nk100: z.string().optional(),
});
/**
 * 1회 백오프 재시도가 허용되는 순수 읽기 전용(부작용 0) KIS 모의 GET 엔드포인트·TR 화이트리스트.
 * POST 주문·정정·취소·토큰·접속키 및 미등록 경로는 어떠한 경우에도 재시도하지 않는다.
 */
export const IDEMPOTENT_READ_ENDPOINTS: ReadonlyMap<string, string> = new Map([
  ['/uapi/domestic-stock/v1/quotations/inquire-price', 'FHKST01010100'],
  ['/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100'],
  ['/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn', 'FHKST01010200'],
  ['/uapi/domestic-stock/v1/quotations/inquire-time-itemchartprice', 'FHKST03010200'],
  ['/uapi/etfetn/v1/quotations/inquire-component-stock-price', 'FHKST121600C0'],
  ['/uapi/domestic-stock/v1/trading/inquire-psbl-order', 'VTTC8908R'],
  ['/uapi/domestic-stock/v1/trading/inquire-daily-ccld', 'VTTC0081R'],
  ['/uapi/domestic-stock/v1/trading/inquire-balance', 'VTTC8434R'],
]);

/** 화이트리스트 GET 요청의 기본 지터 백오프 범위(ms). */
export const DEFAULT_RETRY_BACKOFF_MIN_MS = 600;
export const DEFAULT_RETRY_BACKOFF_MAX_MS = 1000;
/** TPS(초당 거래건수) 초과 시 동적 쿨다운·GET 재시도 대상으로 취급하는 공식 KIS 게이트웨이 오류 코드 단일 집합. */
export const RATE_LIMIT_TPS_CODES: ReadonlySet<string> = new Set(['EGW00201', 'EGW00215']);
/** TPS(EGW00201/EGW00215) 수신 시 직렬 큐 다음 요청에 적용하는 동적 추가 쿨다운 초기 단계값·상한·단조 시각 TTL(ms). */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 1100;
export const MAX_RATE_LIMIT_COOLDOWN_MS = 2500;
export const DEFAULT_RATE_LIMIT_COOLDOWN_TTL_MS = 30_000;
/**
 * 단일 업무 GET 요청이 인증 갱신 후 재조회(최대 1회)와 일시 오류 지터 백오프 재시도(최대 1회)를 조합해도
 * 넘지 못하는 업무 GET 시도 상한(초기 1회 포함 총 3회).
 */
export const MAX_TOTAL_READ_ATTEMPTS = 3;
/**
 * 단일 읽기 호출이 빈 캐시 최초 `/oauth2/tokenP` 발급, 업무 GET 시도, 만료 재발급 `/oauth2/tokenP`를
 * 모두 합산해도 절대 초과할 수 없는 총 HTTP 전송 예산 상한(`<= 4`).
 */
export const MAX_TOTAL_READ_HTTP_TRANSMISSIONS = 4;

/** KIS 4레인 우선순위 등급 (`P0` 보호청산·긴급취소 > `P1` 일반주문·대조 > `P2` 실시간 시세·잔고 > `P3` 배치 일봉·ETF). */
export type KisPriority = 'P0' | 'P1' | 'P2' | 'P3';

export const DEFAULT_P0_RESERVED_SLOTS = 16;
export const DEFAULT_P1_RESERVED_SLOTS = 16;
export const DEFAULT_P2_MAX_SLOTS = 30;
export const DEFAULT_P3_MAX_SLOTS = 30;
export const DEFAULT_STARVATION_SKIP_LIMIT = 5;
export const DEFAULT_STARVATION_AGING_MS = 10_000;
export const DEFAULT_MAX_CONSECUTIVE_P0_BURST = 5;

/** 정상 JSON 응답 및 오류 본문 스트림 읽기 최대 바이트 상한. */
export const MAX_OK_RESPONSE_BYTES = 1_048_576;
export const MAX_ERROR_RESPONSE_BYTES = 16_384;

const PRIORITY_LANES: readonly KisPriority[] = ['P0', 'P1', 'P2', 'P3'];
const AUTH_DENIED_CODES = new Set(['EGW00103', 'EGW00105', 'EGW00121', 'EGW00122']);
/** 인증 경로(`/oauth2/tokenP`, `/oauth2/Approval`)에서 외부 노출이 허용되는 확인된 공식 KIS 게이트웨이 오류 코드 화이트리스트. */
export const ALLOWED_KIS_AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  'EGW00001',
  'EGW00002',
  'EGW00101',
  'EGW00102',
  'EGW00103',
  'EGW00104',
  'EGW00105',
  'EGW00121',
  'EGW00122',
  'EGW00123',
  'EGW00133',
  'EGW00201',
  'EGW00206',
  'EGW00215',
  'EGW00300',
]);
export const UNKNOWN_AUTH_ERROR_CODE = 'UNKNOWN_AUTH_ERROR';
const ALLOWED_ORDER_REJECTION_TOP_KEYS: ReadonlySet<string> = new Set([
  'rt_cd',
  'msg_cd',
  'msg1',
  'output',
  'output1',
  'output2',
]);
const MAX_SUMMARY_LENGTH = 160;

/** 토큰 취득 결과 및 해당 취득이 소비한 실제 HTTP 전송 비용(R4-M1). */
export interface KisTokenAcquisition {
  readonly token: string;
  readonly source: 'cache' | 'issued' | 'joined';
  readonly httpCost: 0 | 1;
}

class KisHttpBudgetExhaustedError extends Error {
  constructor() {
    super('KIS 모의 읽기 요청의 총 HTTP 전송 예산 상한에 도달했습니다.');
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isEmptyOrderRejectionOutputField(container: unknown): boolean {
  if (container === undefined || container === null) return true;
  if (typeof container === 'string') return container.trim().length === 0;
  if (Array.isArray(container)) return container.length === 0;
  if (!isPlainRecord(container)) return false;
  for (const key of Reflect.ownKeys(container)) {
    if (typeof key !== 'string') return false;
    const val = container[key];
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' && val.trim().length === 0) continue;
    return false;
  }
  return true;
}

/**
 * 주문·정정취소(비인증 POST) 응답이 확정 거절(`KisRejected`)로 인정되기 위한 strict allowlist 구조 검증(R4-B1).
 * - plain object이며 최상위 own key가 허용 메타 집합(`rt_cd`, `msg_cd`, `msg1`, `output`, `output1`, `output2`)에만 속해야 한다(`OUTPUT`·미지 키 거부).
 * - `rt_cd === '1'`, `msg_cd`는 비어있지 않은 유효 코드 문자열, `msg1`은 `undefined`/`null`/문자열이어야 한다.
 * - `output`, `output1`, `output2`는 존재할 때 `undefined`/`null`/공백 문자열/빈 배열 `[]`/모든 프로퍼티 값이 비어있는 1단계 평면 plain object만 허용한다.
 */
function isValidOrderMutationRejectionBody(body: unknown): body is Record<string, unknown> {
  if (!isPlainRecord(body)) return false;
  for (const key of Reflect.ownKeys(body)) {
    if (typeof key !== 'string' || !ALLOWED_ORDER_REJECTION_TOP_KEYS.has(key)) {
      return false;
    }
  }
  if (body.rt_cd !== '1') return false;
  if (
    typeof body.msg_cd !== 'string' ||
    body.msg_cd.trim().length === 0 ||
    !/^[A-Za-z0-9_-]{1,30}$/.test(body.msg_cd.trim())
  ) {
    return false;
  }
  if (body.msg1 !== undefined && body.msg1 !== null && typeof body.msg1 !== 'string') {
    return false;
  }
  for (const outKey of ['output', 'output1', 'output2'] as const) {
    if (outKey in body && !isEmptyOrderRejectionOutputField(body[outKey])) {
      return false;
    }
  }
  return true;
}

/**
 * HTTP 메서드·경로·TR ID가 부작용 없는 순수 읽기 화이트리스트 GET인지 판정한다.
 */
export function isRetryableIdempotentGet(method: string | undefined, endpoint: string, trId?: string): boolean {
  return method === 'GET' && trId !== undefined && IDEMPOTENT_READ_ENDPOINTS.get(endpoint) === trId;
}

/** KIS 오류 진단을 위한 하위 호환 안전 메타데이터. */
export interface KisFailureMeta {
  readonly httpStatus?: number;
  readonly code?: string;
  readonly trId?: string;
  readonly endpoint?: string;
  readonly detail?: string;
}

/** KisClient 재시도·백오프·동적 쿨다운 설정 옵션(테스트 결정론 주입 지원). */
export interface KisClientOptions {
  /** 화이트리스트 GET 재시도 백오프 최소 대기시간(ms). */
  retryBackoffMinMs?: number;
  /** 화이트리스트 GET 재시도 백오프 최대 대기시간(ms). */
  retryBackoffMaxMs?: number;
  /** EGW00201/EGW00215 수신 시 다음 직렬 큐 요청에 추가할 초기 동적 쿨다운(ms, 최대 2500ms). */
  rateLimitCooldownMs?: number;
  /** EGW00201/EGW00215 동적 쿨다운의 단조 시각 자동 만료 TTL(ms, 기본 30,000ms). */
  rateLimitCooldownTtlMs?: number;
  /** 정상(2xx) 응답 본문 스트림 최대 바이트 상한(기본 1 MiB). */
  maxResponseBytes?: number;
  /** 비정상(!2xx) 응답 본문 스트림 최대 바이트 상한(기본 16 KiB). */
  maxErrorResponseBytes?: number;
  /** 레인별 전용 예약/백프레셔 슬롯 상한 오버라이드(테스트 결정론 주입용). */
  laneCapacities?: Partial<Record<KisPriority, number>>;
  /** 하위 레인 기아 방지 승격에 필요한 건너뜀 횟수 상한(기본 5회). */
  starvationSkipLimit?: number;
  /** 하위 레인 기아 방지 승격 대기 시간(ms, 기본 10,000ms). */
  starvationAgingMs?: number;
  /** P0 연속 폭주 시 하위 기아 항목에 1회 양보하기 전 최대 연속 P0 실행 횟수(기본 5회). */
  maxConsecutiveP0Burst?: number;
  /** 지터 계산용 난수 함수(0 이상 1 미만). */
  random?: () => number;
  /** 단조 시계(ms). 기본값은 호출 시점의 `performance.now()`. */
  monotonicNow?: () => number;
  /** 연속 치명 오류(upstream/network/permission) 서킷브레이커 발동 임계치(기본 5회). */
  circuitBreakerThreshold?: number;
  /** 서킷브레이커 오픈 유지 시간(ms, 기본 60,000ms). */
  circuitBreakerCooldownMs?: number;
  /** 서킷브레이커 오픈 전환 시 단방향 관측·알림 콜백. */
  onCircuitBreakerTrip?: (info: {
    consecutiveFailures: number;
    kind: ConnectionFailure['kind'];
    endpoint: string;
    httpStatus?: number;
    message: string;
    openUntilMs: number;
  }) => void;
  /** `FHKST01010200` 10호가 조회 성공 시 비동기 미시구조(OBI) 기록용 경량 관측 훅 (`null` 지정 시 비활성화). */
  onOrderbookSnapshot?: ((snapshot: KisOrderbook) => void) | null;
  /** 테스트·운영용 프로세스 간 IPC 디렉터리 오버라이드(`GON_STOCK_KIS_IPC_DIR`과 동일). */
  ipcDir?: string;
  /** 프로세스 간 IPC 세부 설정(미지정 시 비테스트 환경 자동 활성화, `false`로 명시 비활성화 가능). */
  ipc?:
    | boolean
    | {
        enabled?: boolean;
        ipcDir?: string;
        kisEnv?: string;
        pid?: number;
        isProcessAlive?: (pid: number) => boolean;
        getProcessStartTime?: (pid: number) => string | null;
        wallNow?: () => number;
        hostMonotonicNowMs?: () => number;
        bootId?: string;
        tokenLockLeaseMs?: number;
        tokenLockWaitMs?: number;
        busyRetryBudgetMs?: number;
        maxLowPrioritySlots?: number;
        maxLowPriorityLookaheadMs?: number;
        maxLowPriorityWaitMs?: number;
        maxHighPriorityWaitMs?: number;
        highPriorityReserveTtlMs?: number;
        maxPacingHorizonMs?: number;
        maxRateLimitCooldownTtlMs?: number;
        waiterTtlMs?: number;
        onBeforeTokenCommitInTx?: () => void;
      };
}

interface InFlightAuthState {
  promise: Promise<{ token: string; transportStarted: boolean }>;
  transportStarted: boolean;
  activeWaiters: number;
  hasP0Waiter: boolean;
  readonly waitersAbortController: AbortController;
  disposePreTransportResources?: () => void;
  readonly onTransportStartedListeners: Set<() => void>;
}

export type KisApiErrorReason =
  | 'timeout'
  | 'caller_abort'
  | 'transport_error'
  | 'body_stream_timeout'
  | 'body_stream_error'
  | 'http_status_error'
  | 'kis_rejected'
  | 'invalid_contract'
  | 'auth_expired'
  | 'retry_exhausted';

type BeforeSend = (checkRequestWindow: () => void) => void;
interface Credentials { key: string; secret: string; account: string; product: string }

/** KIS 모의 API 오류(안전 진단 메타 포함). */
export class KisFailure extends Error {
  readonly httpStatus?: number;
  readonly code?: string;
  readonly trId?: string;
  readonly endpoint?: string;
  readonly detail?: string;
  constructor(message: string, readonly kind: ConnectionFailure['kind'], meta?: KisFailureMeta) {
    super(message);
    this.httpStatus = meta?.httpStatus;
    this.code = meta?.code;
    this.trId = meta?.trId;
    this.endpoint = meta?.endpoint;
    this.detail = meta?.detail;
  }
}

/** KIS 비즈니스 거부 오류(`rt_cd !== "0"` 등). */
export class KisRejected extends KisFailure {
  constructor(message: string, kind: ConnectionFailure['kind'] = 'rejected', meta?: KisFailureMeta) {
    super(message, kind, meta);
  }
}

/** KIS 서버로 실제 전송되기 전에 로컬에서 차단된 오류. */
export class KisNotSent extends KisFailure {
  constructor(message: string, kind: ConnectionFailure['kind'] = 'rejected', meta?: KisFailureMeta) {
    super(message, kind, meta);
  }
}

export class KisDataError extends Error { constructor(readonly kind: 'request' | 'contract', message: string) { super(message); } }

class KisAuthExpired extends KisRejected {
  constructor(message: string, meta?: KisFailureMeta) {
    super(message, 'expired', meta);
  }
}

/** 화이트리스트 GET에서 1회 백오프 재시도 대상인 일시 업스트림·초당 제한 오류인지 판정한다. */
export function isRetryableReadFailure(error: unknown): boolean {
  if (!(error instanceof KisFailure) || error instanceof KisAuthExpired || error instanceof KisNotSent) {
    return false;
  }
  // 응답 헤더 수신 후 본문 읽기 타임아웃·중단(network + httpStatus 5xx) 포함 모든 네트워크 오류는 재시도 금지
  if (error.kind === 'network') return false;
  const normalizedCode = typeof error.code === 'string' ? error.code.trim() : undefined;
  if (normalizedCode && AUTH_DENIED_CODES.has(normalizedCode)) return false;
  if (normalizedCode && RATE_LIMIT_TPS_CODES.has(normalizedCode)) {
    return error.httpStatus === undefined || error.httpStatus === 200 || (error.httpStatus >= 500 && error.httpStatus <= 503);
  }
  return error.httpStatus === 500 || error.httpStatus === 502 || error.httpStatus === 503;
}

const validSecret = (value: string) => value.length > 0 && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);

/** 예외를 민감정보 없는 `ConnectionFailure` 진단 구조로 변환한다. */
const safeFailure = (error: unknown): ConnectionFailure => {
  if (error instanceof KisFailure) {
    return {
      kind: error.kind,
      message: error.message,
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
      ...(error.code !== undefined ? { code: error.code } : {}),
      ...(error.trId !== undefined ? { trId: error.trId } : {}),
      ...(error.endpoint !== undefined ? { endpoint: error.endpoint } : {}),
      ...(error.detail !== undefined ? { detail: error.detail } : {}),
    };
  }
  return { kind: 'upstream', message: 'KIS 모의 요청을 완료하지 못했습니다. 잠시 후 다시 확인하세요.' };
};
async function within<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([promise, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

interface KisDispatchState {
  transportStarted: boolean;
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted && error === signal.reason) return true;
  if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  return Boolean(signal?.aborted);
}

/**
 * R4-B1: 송신 개시 전(`transportStarted === false`)에만 호출자 `signal`로 즉시 이탈하고,
 * 실제 HTTP 발사(`transportStarted === true`) 이후에는 `activeReqSignal`을 통한 transport 중단·분류 결과를 기다린다.
 */
async function withinWhenNotDispatched<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  dispatchState: KisDispatchState,
): Promise<T> {
  if (!signal || dispatchState.transportStarted) return promise;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => {
      if (!dispatchState.transportStarted) {
        reject(signal.reason);
      }
    };
    if (signal.aborted && !dispatchState.transportStarted) {
      abort();
    } else if (!signal.aborted) {
      signal.addEventListener('abort', abort, { once: true });
    }
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/**
 * 응답 스트림을 최대 `maxBytes` 바이트까지만 읽고 초과 시 즉시 스트림을 취소한다.
 * - `TextDecoder('utf-8', { fatal: false })`의 `{ stream: true }` 모드를 사용하여
 *   절단 경계가 다바이트 UTF-8 시퀀스 중간에 걸리더라도 깨진 대체 문자(`U+FFFD`) 조각을 남기지 않는다.
 */
export async function readLimitedText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean; byteLength: number }> {
  signal?.throwIfAborted();
  const safeCap = Math.max(1, Math.floor(maxBytes));
  if (!response.body) {
    const fallback = await within(response.text(), signal);
    const encoded = new TextEncoder().encode(fallback);
    if (encoded.byteLength <= safeCap) {
      return { text: fallback, truncated: false, byteLength: encoded.byteLength };
    }
    const dec = new TextDecoder('utf-8', { fatal: false });
    return {
      text: dec.decode(encoded.subarray(0, safeCap), { stream: true }),
      truncated: true,
      byteLength: safeCap,
    };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const parts: string[] = [];
  let byteLength = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await within(reader.read(), signal);
      if (done) break;
      if (!(value instanceof Uint8Array) || value.byteLength === 0) continue;
      if (byteLength + value.byteLength <= safeCap) {
        parts.push(decoder.decode(value, { stream: true }));
        byteLength += value.byteLength;
      } else {
        const remain = Math.max(0, safeCap - byteLength);
        if (remain > 0) {
          parts.push(decoder.decode(value.subarray(0, remain), { stream: true }));
          byteLength += remain;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!truncated) {
      const tail = decoder.decode();
      if (tail) parts.push(tail);
    }
    return { text: parts.join(''), truncated, byteLength };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 닫히지 않은 `<` 반복 입력에서도 정규식 백트래킹(`O(N^2)`) 없이 단일 선형 패스(`O(N)`)로
 * `<script>`, `<style>` 블록과 HTML 태그를 제거한다.
 */
function stripHtmlLinear(raw: string): string {
  const removeBlock = (src: string, tagName: 'script' | 'style'): string => {
    const lower = src.toLowerCase();
    const openPat = `<${tagName}`;
    const closePat = `</${tagName}>`;
    let cursor = 0;
    let out = '';
    while (cursor < src.length) {
      const idx = lower.indexOf(openPat, cursor);
      if (idx < 0) {
        out += src.slice(cursor);
        break;
      }
      const afterChar = lower[idx + openPat.length];
      const isBoundary =
        afterChar === undefined ||
        afterChar === '>' ||
        afterChar === '/' ||
        afterChar === ' ' ||
        afterChar === '\t' ||
        afterChar === '\n' ||
        afterChar === '\r';
      if (!isBoundary) {
        out += src.slice(cursor, idx + openPat.length);
        cursor = idx + openPat.length;
        continue;
      }
      out += src.slice(cursor, idx) + ' ';
      const closeIdx = lower.indexOf(closePat, idx + openPat.length);
      if (closeIdx < 0) {
        break;
      }
      cursor = closeIdx + closePat.length;
    }
    return out;
  };

  const withoutBlocks = removeBlock(removeBlock(raw, 'script'), 'style');
  const len = withoutBlocks.length;
  let out = '';
  let i = 0;
  while (i < len) {
    if (withoutBlocks.charCodeAt(i) !== 60 /* '<' */) {
      const nextLt = withoutBlocks.indexOf('<', i);
      if (nextLt < 0) {
        out += withoutBlocks.slice(i);
        break;
      }
      out += withoutBlocks.slice(i, nextLt);
      i = nextLt;
      continue;
    }
    let j = i + 1;
    while (j < len) {
      const code = withoutBlocks.charCodeAt(j);
      if (code === 62 /* '>' */ || code === 60 /* '<' */) break;
      j += 1;
    }
    if (j < len && withoutBlocks.charCodeAt(j) === 62 /* '>' */) {
      out += ' ';
      i = j + 1;
    } else {
      out += withoutBlocks.slice(i, j);
      i = j;
    }
  }
  return out;
}

class KisPumpPreemptedError extends Error {
  constructor() {
    super('KIS 펌프 상위 우선순위 선점');
  }
}

function priorityRank(priority: KisPriority | 'AUTH'): number {
  switch (priority) {
    case 'AUTH':
      return 0;
    case 'P0':
      return 1;
    case 'P1':
      return 2;
    case 'P2':
      return 3;
    case 'P3':
      return 4;
  }
}

interface KisQueueTask {
  readonly priority: KisPriority | 'AUTH';
  readonly enqueuedAtMs: number;
  skippedCount: number;
  readonly ipcTicket: KisIpcPacingTicket | null;
  readonly allowAuthP0Fallback: boolean;
  readonly signal?: AbortSignal;
  readonly isCancelled: () => boolean;
  readonly failBeforeRun: (err: unknown) => void;
  readonly run: (ipcSlotGranted: boolean) => Promise<void>;
}

interface KisSlotLease {
  readonly release: () => void;
}
/**
 * 지정 시간(ms)만큼 대기하며 `AbortSignal` 중단 시 타이머(`clearTimeout`)와 리스너를 즉시 정리한다.
 */
function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let onAbort: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
export const koreaDate = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date()).replaceAll('-', '');
export const koreaTime = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(11, 19).replaceAll(':', '');
const MAX_SYMBOL_CACHE_ENTRIES = 100;
function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V) {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= MAX_SYMBOL_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}
const nonNegIntField = z.union([z.literal(''), z.string().regex(/^\d+$/)]).transform(v => (v === '' ? 0 : Number(v))).refine(Number.isSafeInteger);
const optNonNegIntField = nonNegIntField.optional().transform(v => v ?? 0);
const orderbookOutput1Schema = z.object({
  askp1: nonNegIntField, askp2: optNonNegIntField, askp3: optNonNegIntField, askp4: optNonNegIntField, askp5: optNonNegIntField,
  askp6: optNonNegIntField, askp7: optNonNegIntField, askp8: optNonNegIntField, askp9: optNonNegIntField, askp10: optNonNegIntField,
  bidp1: nonNegIntField, bidp2: optNonNegIntField, bidp3: optNonNegIntField, bidp4: optNonNegIntField, bidp5: optNonNegIntField,
  bidp6: optNonNegIntField, bidp7: optNonNegIntField, bidp8: optNonNegIntField, bidp9: optNonNegIntField, bidp10: optNonNegIntField,
  askp_rsqn1: optNonNegIntField, askp_rsqn2: optNonNegIntField, askp_rsqn3: optNonNegIntField, askp_rsqn4: optNonNegIntField, askp_rsqn5: optNonNegIntField,
  askp_rsqn6: optNonNegIntField, askp_rsqn7: optNonNegIntField, askp_rsqn8: optNonNegIntField, askp_rsqn9: optNonNegIntField, askp_rsqn10: optNonNegIntField,
  bidp_rsqn1: optNonNegIntField, bidp_rsqn2: optNonNegIntField, bidp_rsqn3: optNonNegIntField, bidp_rsqn4: optNonNegIntField, bidp_rsqn5: optNonNegIntField,
  bidp_rsqn6: optNonNegIntField, bidp_rsqn7: optNonNegIntField, bidp_rsqn8: optNonNegIntField, bidp_rsqn9: optNonNegIntField, bidp_rsqn10: optNonNegIntField,
  total_askp_rsqn: nonNegIntField.optional(),
  total_bidp_rsqn: nonNegIntField.optional(),
  aspr_acpt_hour: z.union([z.literal(''), z.string().regex(/^\d{6}$/)]).optional(),
});
const orderbookResponseSchema = z.object({
  rt_cd: z.unknown().optional(),
  output1: orderbookOutput1Schema,
  output2: z.union([
    z.object({ antc_cnpr: nonNegIntField.optional() }),
    z.array(z.object({ antc_cnpr: nonNegIntField.optional() })),
  ]).optional(),
});
const intradayResponseSchema = z.object({
  rt_cd: z.unknown().optional(),
  output2: z.array(z.object({
    stck_bsop_date: z.string().optional().default(''),
    stck_cntg_hour: z.string().optional().default(''),
    stck_oprc: z.string().optional().default(''),
    stck_hgpr: z.string().optional().default(''),
    stck_lwpr: z.string().optional().default(''),
    stck_prpr: z.string().optional().default(''),
    cntg_vol: z.string().optional().default(''),
  })),
});
export class KisClient {
  private token?: { value: string; until: number; untilMono?: number };
  private inFlightAuth?: InFlightAuthState;
  private lastCall = -Infinity;
  private readonly laneCapacity: Record<KisPriority, number>;
  private readonly laneOccupied: Record<KisPriority, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  /** 전체 우선순위 레인의 현재 점유(비행 중 + 대기열) 요청 합계를 반환한다(하위 호환 진단용). */
  get pending(): number {
    return (
      this.laneOccupied.P0 +
      this.laneOccupied.P1 +
      this.laneOccupied.P2 +
      this.laneOccupied.P3
    );
  }
  private readonly lanes: Record<KisPriority, KisQueueTask[]> = { P0: [], P1: [], P2: [], P3: [] };
  private readonly authQueue: KisQueueTask[] = [];
  private pumpRunning = false;
  private wakePacingWait?: () => void;
  private currentPumpWaitPriority: (KisPriority | 'AUTH') | null = null;
  private currentPumpPromotedByAging = false;
  private preemptPumpWait?: () => void;
  private activeTransportCount = 0;
  private consecutiveP0Dispatches = 0;
  private readonly starvationSkipLimit: number;
  private readonly starvationAgingMs: number;
  private readonly maxConsecutiveP0Burst: number;
  private nextAuthAtMono = -Infinity;
  private authError?: Error;
  private balanceRequest?: Promise<ConnectionState>;
  private accountState = disconnectedConnection();
  private quotes = new Map<string, KisQuote>();
  private quoteRequests = new Map<string, Promise<KisQuote>>();
  private barsCache = new Map<string, { observedAt: number; sessionDate: string; rows: KisBar[] }>();
  private barRequests = new Map<string, Promise<KisBar[]>>();
  private orderbooks = new Map<string, KisOrderbook>();
  private orderbookRequests = new Map<string, Promise<KisOrderbook>>();
  private intradayCache = new Map<string, KisIntraday>();
  private intradayCloseHours = new Map<string, string>();
  private intradayRequests = new Map<string, Promise<KisIntraday>>();
  private requestDeadline = Infinity;
  private requestWallDeadline = Infinity;
  private readonly baseOrigin: string;
  private approvalKeyState?: { value: string; issuedAt: number; day: string };
  private approvalInFlight?: Promise<string>;
  private nextApprovalAt = -Infinity;
  private approvalDailyCount = { day: '', count: 0 };
  private dynamicCooldownMs = 0;
  private dynamicCooldownUntilMs = -Infinity;
  private readonly retryBackoffMinMs: number;
  private readonly retryBackoffMaxMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly rateLimitCooldownTtlMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxErrorResponseBytes: number;
  private readonly random: () => number;
  private readonly monotonicNow: () => number;
  private consecutiveCircuitFailures = 0;
  private circuitOpenUntilMs = -Infinity;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitBreakerCooldownMs: number;
  private circuitBreakerObserver?: KisClientOptions['onCircuitBreakerTrip'];
  private orderbookObserver: ((snapshot: KisOrderbook) => void) | null;
  private readonly ipcInitOptions: Omit<KisIpcCoordinatorOptions, 'appKey' | 'onWarning'> | null;
  private ipcCoordinator: KisIpcCoordinator | null = null;
  private closed = false;
  private closedConnectionSnapshot?: ConnectionState;
  private readonly clientShutdownController = new AbortController();
  private readonly queuedCancelCallbacks = new Set<() => void>();
  constructor(
    private credentials: Credentials,
    private transport: typeof fetch = fetch,
    private spacing = 1100,
    baseUrl = BASE,
    private now: () => number = Date.now,
    options: KisClientOptions = {},
  ) {
    this.baseOrigin = assertPaperKisRestEndpoint(baseUrl);
    const defaultMin = spacing === 0 ? 0 : DEFAULT_RETRY_BACKOFF_MIN_MS;
    const defaultMax = spacing === 0 ? 0 : DEFAULT_RETRY_BACKOFF_MAX_MS;
    const rawMin = typeof options.retryBackoffMinMs === 'number' && Number.isFinite(options.retryBackoffMinMs)
      ? options.retryBackoffMinMs
      : defaultMin;
    const rawMax = typeof options.retryBackoffMaxMs === 'number' && Number.isFinite(options.retryBackoffMaxMs)
      ? options.retryBackoffMaxMs
      : Math.max(defaultMax, rawMin);
    this.retryBackoffMinMs = Math.max(0, Math.floor(rawMin));
    this.retryBackoffMaxMs = Math.max(this.retryBackoffMinMs, Math.floor(rawMax));
    const defaultCooldown = spacing === 0 ? 0 : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    const rawCooldown = typeof options.rateLimitCooldownMs === 'number' && Number.isFinite(options.rateLimitCooldownMs)
      ? options.rateLimitCooldownMs
      : defaultCooldown;
    this.rateLimitCooldownMs = Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(0, Math.floor(rawCooldown)));
    const rawCooldownTtl =
      typeof options.rateLimitCooldownTtlMs === 'number' &&
      Number.isFinite(options.rateLimitCooldownTtlMs) &&
      options.rateLimitCooldownTtlMs > 0
        ? Math.floor(options.rateLimitCooldownTtlMs)
        : DEFAULT_RATE_LIMIT_COOLDOWN_TTL_MS;
    this.rateLimitCooldownTtlMs = rawCooldownTtl;
    this.maxResponseBytes =
      typeof options.maxResponseBytes === 'number' &&
      Number.isFinite(options.maxResponseBytes) &&
      options.maxResponseBytes >= 64
        ? Math.floor(options.maxResponseBytes)
        : MAX_OK_RESPONSE_BYTES;
    this.maxErrorResponseBytes =
      typeof options.maxErrorResponseBytes === 'number' &&
      Number.isFinite(options.maxErrorResponseBytes) &&
      options.maxErrorResponseBytes >= 64
        ? Math.floor(options.maxErrorResponseBytes)
        : MAX_ERROR_RESPONSE_BYTES;
    const sanitizeCap = (raw: number | undefined, fallback: number) =>
      typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback;
    this.laneCapacity = {
      P0: sanitizeCap(options.laneCapacities?.P0, DEFAULT_P0_RESERVED_SLOTS),
      P1: sanitizeCap(options.laneCapacities?.P1, DEFAULT_P1_RESERVED_SLOTS),
      P2: sanitizeCap(options.laneCapacities?.P2, DEFAULT_P2_MAX_SLOTS),
      P3: sanitizeCap(options.laneCapacities?.P3, DEFAULT_P3_MAX_SLOTS),
    };
    this.starvationSkipLimit = sanitizeCap(options.starvationSkipLimit, DEFAULT_STARVATION_SKIP_LIMIT);
    this.starvationAgingMs =
      typeof options.starvationAgingMs === 'number' &&
      Number.isFinite(options.starvationAgingMs) &&
      options.starvationAgingMs > 0
        ? Math.floor(options.starvationAgingMs)
        : DEFAULT_STARVATION_AGING_MS;
    this.maxConsecutiveP0Burst = sanitizeCap(
      options.maxConsecutiveP0Burst,
      DEFAULT_MAX_CONSECUTIVE_P0_BURST,
    );
    this.random = options.random ?? Math.random;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.circuitBreakerThreshold =
      typeof options.circuitBreakerThreshold === 'number' &&
      Number.isFinite(options.circuitBreakerThreshold) &&
      options.circuitBreakerThreshold >= 1
        ? Math.floor(options.circuitBreakerThreshold)
        : 5;
    this.circuitBreakerCooldownMs =
      typeof options.circuitBreakerCooldownMs === 'number' &&
      Number.isFinite(options.circuitBreakerCooldownMs) &&
      options.circuitBreakerCooldownMs >= 0
        ? Math.floor(options.circuitBreakerCooldownMs)
        : 60_000;
    this.circuitBreakerObserver = options.onCircuitBreakerTrip;
    this.orderbookObserver =
      options.onOrderbookSnapshot === undefined
        ? (snapshot) => {
            const kstDay = toKstIsoDate(snapshot.observedAt) ?? isoDay(koreaDate());
            sharedMicrostructureAggregator.recordOrderbook(
              snapshot,
              undefined,
              this.resolveNotice(kstDay),
            );
          }
        : options.onOrderbookSnapshot;

    const ipcOpt = typeof options.ipc === 'object' && options.ipc !== null ? options.ipc : undefined;
    const explicitIpcEnabled =
      typeof options.ipc === 'boolean' ? options.ipc : ipcOpt?.enabled;
    const explicitIpcDir = ipcOpt?.ipcDir ?? options.ipcDir;
    const resolvedIpc = resolveKisIpcConfig({
      enabled: explicitIpcEnabled,
      ipcDir: explicitIpcDir,
    });
    const dynamicWallNow = ipcOpt?.wallNow ?? (now === Date.now ? () => Date.now() : now);
    this.ipcInitOptions = resolvedIpc.enabled
      ? {
          ipcDir: resolvedIpc.ipcDir,
          kisEnv: ipcOpt?.kisEnv ?? 'paper',
          baseOrigin: this.baseOrigin,
          pid: ipcOpt?.pid,
          isProcessAlive: ipcOpt?.isProcessAlive,
          getProcessStartTime: ipcOpt?.getProcessStartTime,
          wallNow: dynamicWallNow,
          monotonicNow: options.monotonicNow,
          hostMonotonicNowMs: ipcOpt?.hostMonotonicNowMs,
          bootId: ipcOpt?.bootId,
          random: this.random,
          tokenLockLeaseMs: ipcOpt?.tokenLockLeaseMs,
          tokenLockWaitMs: ipcOpt?.tokenLockWaitMs,
          busyRetryBudgetMs: ipcOpt?.busyRetryBudgetMs,
          maxLowPrioritySlots: ipcOpt?.maxLowPrioritySlots,
          maxLowPriorityLookaheadMs: ipcOpt?.maxLowPriorityLookaheadMs,
          maxLowPriorityWaitMs: ipcOpt?.maxLowPriorityWaitMs,
          maxHighPriorityWaitMs: ipcOpt?.maxHighPriorityWaitMs,
          highPriorityReserveTtlMs: ipcOpt?.highPriorityReserveTtlMs,
          maxPacingHorizonMs: ipcOpt?.maxPacingHorizonMs,
          maxRateLimitCooldownTtlMs: ipcOpt?.maxRateLimitCooldownTtlMs,
          waiterTtlMs: ipcOpt?.waiterTtlMs,
          onBeforeTokenCommitInTx: ipcOpt?.onBeforeTokenCommitInTx,
        }
      : null;
  }

  /** 현재 KIS 클라이언트에 고정된 REST 엔드포인트 Origin을 반환한다. */
  restBaseOrigin(): string {
    return this.baseOrigin;
  }

  isShuttingDown(): boolean {
    return this.closed || this.clientShutdownController.signal.aborted;
  }

  private safeNowMs(): number {
    const raw = this.now();
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.floor(raw);
    }
    return Date.now();
  }

  private getIpc(): KisIpcCoordinator | null {
    if (this.isShuttingDown()) {
      throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    }
    if (!this.ipcInitOptions || !this.configured()) {
      return null;
    }
    if (!this.ipcCoordinator) {
      this.ipcCoordinator = new KisIpcCoordinator({
        ...this.ipcInitOptions,
        appKey: this.credentials.key,
        onWarning: (warning) => this.logKisIpcWarning(warning),
      });
    }
    return this.ipcCoordinator;
  }

  private logKisIpcWarning(warning: KisIpcWarningEvent, extra?: { phase?: string; fallback?: string }): void {
    if (this.isShuttingDown()) return;
    const rawPayload = {
      event: extra?.fallback ? 'kis_ipc_p0_local_fallback' : 'kis_ipc_warning',
      timestamp: new Date(this.safeNowMs()).toISOString(),
      reason: warning.reason,
      detail: warning.detail,
      namespacePrefix: warning.namespacePrefix,
      ...(extra?.phase ? { phase: extra.phase } : {}),
      ...(extra?.fallback ? { fallback: extra.fallback } : {}),
    };
    const sanitized = redactSensitiveValue(
      rawPayload,
      this.collectClientSecrets(),
      process.env,
      (text) => this.redactSensitive(text),
    );
    console.warn(JSON.stringify(sanitized));
  }

  /**
   * KIS 클라이언트 및 프로세스 간 IPC 리소스(진행 중 HTTP 취소·보유 토큰 락·대기열 타이머·SQLite 핸들)를 즉시 정리한다.
   */
  close(): void {
    if (this.closed) return;
    const snapshotAtClose = this.connection();
    this.closed = true;
    this.closedConnectionSnapshot = snapshotAtClose;
    const closeReason = new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    this.clientShutdownController.abort(closeReason);
    this.preemptPumpWait?.();
    for (const cancel of [...this.queuedCancelCallbacks]) {
      try {
        cancel();
      } catch {
        /* ignore */
      }
    }
    this.queuedCancelCallbacks.clear();
    this.wakePacingWait?.();
    if (this.ipcCoordinator) {
      this.ipcCoordinator.close();
    }
  }
  /** 서킷브레이커 발동 감시 콜백을 등록한다. */
  setCircuitBreakerObserver(observer: KisClientOptions['onCircuitBreakerTrip']): void {
    this.circuitBreakerObserver = observer;
  }
  /** `FHKST01010200` 10호가 스냅샷 수신 시 OBI 집계 훅을 설정한다 (`null` 전달 시 비활성화). */
  setOrderbookObserver(observer: ((snapshot: KisOrderbook) => void) | null | undefined): void {
    this.orderbookObserver =
      observer === undefined
        ? (snapshot) => {
            const kstDay = toKstIsoDate(snapshot.observedAt) ?? isoDay(koreaDate());
            sharedMicrostructureAggregator.recordOrderbook(
              snapshot,
              undefined,
              this.resolveNotice(kstDay),
            );
          }
        : observer;
  }
  /** 현재 KIS 서킷브레이커가 오픈(활성) 상태인지 반환한다. */
  isCircuitBreakerActive(): boolean {
    return this.safeNowMs() < this.circuitOpenUntilMs;
  }
  /** 서킷브레이커를 수동/테스트 목적으로 즉시 오픈 상태로 전환한다. */
  tripCircuitBreaker(reason = 'KIS 서킷브레이커 발동', cooldownMs = this.circuitBreakerCooldownMs): void {
    if (this.isShuttingDown()) return;
    const nowMs = this.safeNowMs();
    const wasOpen = nowMs < this.circuitOpenUntilMs;
    this.consecutiveCircuitFailures = Math.max(this.consecutiveCircuitFailures, this.circuitBreakerThreshold);
    this.circuitOpenUntilMs = nowMs + Math.max(1, Math.floor(cooldownMs));
    if (!wasOpen && this.circuitBreakerObserver && !this.isShuttingDown()) {
      try {
        this.circuitBreakerObserver({
          consecutiveFailures: this.consecutiveCircuitFailures,
          kind: 'upstream',
          endpoint: '/manual-circuit-trip',
          message: this.redactSensitive(reason),
          openUntilMs: this.circuitOpenUntilMs,
        });
      } catch {
        // 관측 콜백 예외 격리
      }
    }
  }
  /** 서킷브레이커 상태를 초기화한다. */
  resetCircuitBreaker(): void {
    if (this.isShuttingDown()) return;
    this.consecutiveCircuitFailures = 0;
    this.circuitOpenUntilMs = -Infinity;
  }
  private recordCircuitFailure(info: {
    kind: ConnectionFailure['kind'];
    endpoint: string;
    httpStatus?: number;
    message: string;
  }): void {
    if (this.isShuttingDown()) return;
    // VTS 미지원 가능성이 있는 연구용 수급 탐색 TR은 KRX 폴백으로 처리하며 브로커 서킷브레이커 카운트에서 제외한다.
    if (info.endpoint === INVESTOR_DAILY_FLOW_ENDPOINT) return;
    if (info.kind !== 'upstream' && info.kind !== 'network' && info.kind !== 'permission') {
      return;
    }
    this.consecutiveCircuitFailures += 1;
    if (this.consecutiveCircuitFailures < this.circuitBreakerThreshold) {
      return;
    }
    const nowMs = this.safeNowMs();
    const wasOpen = nowMs < this.circuitOpenUntilMs;
    this.circuitOpenUntilMs = nowMs + Math.max(1, this.circuitBreakerCooldownMs);
    if (!wasOpen && this.circuitBreakerObserver && !this.isShuttingDown()) {
      try {
        this.circuitBreakerObserver({
          consecutiveFailures: this.consecutiveCircuitFailures,
          kind: info.kind,
          endpoint: info.endpoint,
          ...(info.httpStatus !== undefined ? { httpStatus: info.httpStatus } : {}),
          message: this.redactSensitive(info.message),
          openUntilMs: this.circuitOpenUntilMs,
        });
      } catch {
        // 관측 콜백 예외 격리
      }
    }
  }
  /** 현재 단조 시각 TTL 만료 및 프로세스 간 IPC 공유 상태를 반영한 유효 EGW00201/EGW00215 동적 쿨다운 값(ms)을 반환한다. */
  currentDynamicCooldownMs(): number {
    let localActive = 0;
    if (this.dynamicCooldownMs > 0) {
      if (this.monotonicNow() >= this.dynamicCooldownUntilMs) {
        this.dynamicCooldownMs = 0;
        this.dynamicCooldownUntilMs = -Infinity;
      } else {
        localActive = this.dynamicCooldownMs;
      }
    }
    const sharedActive =
      this.ipcCoordinator && !this.ipcCoordinator.isClosed()
        ? this.ipcCoordinator.peekActiveCooldownMs()
        : 0;
    return Math.max(localActive, sharedActive);
  }
  /** 4레인 우선순위 큐의 레인별 점유 슬롯·대기 건수·전용 인증 대기 상태를 반환한다(관측·테스트 검증용). */
  queueSnapshot(): {
    occupied: Record<KisPriority, number>;
    queued: Record<KisPriority, number>;
    capacity: Record<KisPriority, number>;
    authQueued: number;
    activeTransportCount: number;
  } {
    return {
      occupied: { ...this.laneOccupied },
      queued: {
        P0: this.lanes.P0.length,
        P1: this.lanes.P1.length,
        P2: this.lanes.P2.length,
        P3: this.lanes.P3.length,
      },
      capacity: { ...this.laneCapacity },
      authQueued: this.authQueue.length,
      activeTransportCount: this.activeTransportCount,
    };
  }
  currentTimeMs(): number {
    return this.now();
  }
  currentKstDate(): string {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' })
      .format(new Date(this.now()))
      .replaceAll('-', '');
  }
  private requestSeconds = 15;
  private balanceSeconds = 120;
  private extraSpacingMs = 0;
  private exchangeNotice?: ExchangeNotice;
  configureTiming(policy: {requestSeconds:number; balanceSeconds:number; extraSpacingMs:number; exchangeNotice?:ExchangeNotice}) {
    this.requestSeconds = policy.requestSeconds;
    this.balanceSeconds = policy.balanceSeconds;
    this.extraSpacingMs = policy.extraSpacingMs;
    this.exchangeNotice = policy.exchangeNotice;
  }
  static fromEnvironment(options?: KisClientOptions) {
    return new KisClient(
      {
        key: process.env.KIS_APP_KEY ?? '',
        secret: process.env.KIS_APP_SECRET ?? '',
        account: process.env.KIS_CANO ?? '',
        product: process.env.KIS_ACNT_PRDT_CD ?? '',
      },
      fetch,
      1100,
      BASE,
      Date.now,
      options,
    );
  }
  accountFingerprint() {
    if (!this.configured()) throw new Error('전략 계약의 모의 계좌 설정을 확인하세요.');
    return createHash('sha256').update(this.credentials.account + ':' + this.credentials.product).digest('hex');
  }
  configured() { const c = this.credentials; return Boolean(validSecret(c.key) && validSecret(c.secret) && /^\d{8}$/.test(c.account) && /^\d{2}$/.test(c.product)); }
  private collectClientSecrets(extraSecrets: readonly (string | undefined | null)[] = []): (string | undefined | null)[] {
    const combinedAccount = this.credentials.account && this.credentials.product
      ? [
          `${this.credentials.account}-${this.credentials.product}`,
          `${this.credentials.account}${this.credentials.product}`,
        ]
      : [];
    return [
      ...combinedAccount,
      this.credentials.key,
      this.credentials.secret,
      this.credentials.account,
      this.token?.value,
      this.approvalKeyState?.value,
      process.env.KIS_HTS_ID,
      process.env.KIS_WS_APPROVAL_KEY,
      ...extraSecrets,
    ];
  }
  /**
   * 문자열에서 앱 키·시크릿·계좌번호(CANO/ACNT_PRDT_CD)·Bearer 토큰·승인키·HTS ID·쿼리스트링 및 추가 민감 문자열을 마스킹한다.
   */
  redactSensitive(text: string, extraSecrets: readonly (string | undefined | null)[] = []): string {
    return redactSharedSensitive(text, this.collectClientSecrets(extraSecrets));
  }
  /** KIS 응답 코드가 민감정보를 포함하지 않는 안전한 식별자 패턴인지 검증한다. */
  private extractSafeCode(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!/^[A-Z0-9_-]{1,30}$/.test(trimmed)) return undefined;
    const secrets = [
      this.credentials.key,
      this.credentials.secret,
      this.credentials.account,
      this.token?.value,
      this.approvalKeyState?.value,
      process.env.KIS_HTS_ID,
      process.env.KIS_WS_APPROVAL_KEY,
    ];
    if (secrets.some(secret => typeof secret === 'string' && secret.trim().length >= 3 && trimmed.includes(secret.trim()))) {
      return undefined;
    }
    return trimmed;
  }
  /** 업스트림 응답 본문(JSON msg1/error_description 또는 비-JSON HTML)을 정화·축약(최대 160자)한다. */
  private summarizeUpstreamBody(body: Record<string, unknown> | undefined, rawText: string): string | undefined {
    const candidate =
      body && typeof body.msg1 === 'string' && body.msg1.trim().length > 0
        ? body.msg1
        : body && typeof body.error_description === 'string' && body.error_description.trim().length > 0
          ? body.error_description
          : rawText;
    if (!candidate) return undefined;
    // 1단계: 윈도우 상한 내 선행 마스킹으로 경계에 걸친 비밀값을 제거한 뒤 선형 HTML 태그 제거 수행
    const preRedacted = this.redactSensitive(candidate);
    const stripped = stripHtmlLinear(preRedacted)
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!stripped) return undefined;
    // 2단계: 태그 제거 후 결합된 잔여 문자열 재마스킹
    const redacted = this.redactSensitive(stripped).replace(/\s+/g, ' ').trim();
    if (!redacted) return undefined;
    if (redacted.length <= MAX_SUMMARY_LENGTH) return redacted;
    // 3단계: 코드포인트 안전 절단 및 잘린 [REDACTED] 조각 보정 후 최종 재마스킹
    let shortened = sliceCodePointSafe(redacted, MAX_SUMMARY_LENGTH - 1);
    const lastBracket = shortened.lastIndexOf('[');
    if (
      lastBracket >= 0 &&
      lastBracket > shortened.length - '[REDACTED]'.length &&
      redacted.slice(lastBracket, lastBracket + '[REDACTED]'.length) === '[REDACTED]'
    ) {
      const prefix = shortened.slice(0, lastBracket);
      shortened =
        prefix.length + '[REDACTED]'.length <= MAX_SUMMARY_LENGTH - 1
          ? `${prefix}[REDACTED]`
          : prefix.trimEnd();
    }
    const finalRedacted = this.redactSensitive(shortened).trim();
    return finalRedacted ? `${finalRedacted}…` : undefined;
  }
  /**
   * 구조화 오류 로그(`kis_api_error`)에 기록할 로컬 `requestId`를 검증·정규화한다.
   * 계좌번호·주문번호 등 순수 숫자열이나 클라이언트 비밀값이 섞인 문자열은 즉시 배제(`null`)한다.
   */
  private sanitizeLogRequestId(raw?: string): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > 80) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(trimmed)) return null;
    if (/^\d{6,}$/.test(trimmed)) return null;
    for (const secret of this.collectClientSecrets()) {
      if (typeof secret === 'string' && secret.length > 0 && trimmed.includes(secret)) {
        return null;
      }
    }
    return trimmed;
  }

  /** 민감정보가 완전히 마스킹된 단일행 JSON 구조화 오류 로그를 출력한다. */
  private logKisError(entry: {
    trId?: string;
    endpoint: string;
    httpStatus: number | null;
    msgCode?: string;
    kind: ConnectionFailure['kind'];
    reason?: KisApiErrorReason;
    elapsedMs?: number;
    attempt: number;
    requestId?: string;
    msgSummary?: string;
  }) {
    if (this.isShuttingDown()) return;
    const isAuthEndpoint =
      entry.endpoint === '/oauth2/tokenP' || entry.endpoint === '/oauth2/Approval';
    const resolvedReason: KisApiErrorReason =
      entry.reason ??
      (entry.kind === 'expired'
        ? 'auth_expired'
        : entry.kind === 'contract'
          ? 'invalid_contract'
          : entry.httpStatus !== null && (entry.httpStatus < 200 || entry.httpStatus >= 300)
            ? 'http_status_error'
            : entry.kind === 'network'
              ? 'transport_error'
              : 'kis_rejected');
    const safeElapsedMs =
      typeof entry.elapsedMs === 'number' && Number.isFinite(entry.elapsedMs)
        ? Math.max(0, Math.round(entry.elapsedMs))
        : 0;
    const safeRequestId = this.sanitizeLogRequestId(entry.requestId);
    const rawPayload = {
      event: 'kis_api_error',
      timestamp: new Date(this.safeNowMs()).toISOString(),
      trId: entry.trId ?? null,
      endpoint: entry.endpoint,
      httpStatus: entry.httpStatus,
      msgCode: entry.msgCode ?? null,
      kind: entry.kind,
      reason: resolvedReason,
      elapsedMs: safeElapsedMs,
      attempt: entry.attempt,
      requestId: safeRequestId,
      msgSummary: isAuthEndpoint ? null : (entry.msgSummary ?? null),
    };
    const sanitizedPayload = redactSensitiveValue(
      rawPayload,
      this.collectClientSecrets(),
      process.env,
      text => this.redactSensitive(text),
    );
    const line = JSON.stringify(sanitizedPayload);
    if (
      (entry.httpStatus !== null && entry.httpStatus >= 500) ||
      entry.kind === 'upstream' ||
      entry.kind === 'network'
    ) {
      console.error(line);
    } else {
      console.warn(line);
    }
  }
  /** EGW00201/EGW00215 수신 시 연속 발생 횟수에 따라 단계 증가(상한 캡) 및 단조 시각 TTL을 갱신한다. */
  private applyRateLimitCooldown() {
    if (this.isShuttingDown()) return;
    if (this.rateLimitCooldownMs <= 0) return;
    const active = this.currentDynamicCooldownMs();
    const stepped = active > 0 ? Math.max(this.rateLimitCooldownMs, active * 2) : this.rateLimitCooldownMs;
    this.dynamicCooldownMs = Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, stepped);
    this.dynamicCooldownUntilMs = this.monotonicNow() + this.rateLimitCooldownTtlMs;
  }
  /** 정상 응답 수신 시 동적 쿨다운을 즉시 0으로 리셋하지 않고 절반씩 점진 감쇠한다. */
  private decayRateLimitCooldown() {
    if (this.isShuttingDown()) return;
    const active = this.currentDynamicCooldownMs();
    if (active <= 0) return;
    const minFloor = Math.min(250, Math.max(1, Math.floor(this.rateLimitCooldownMs / 4)));
    const next = Math.floor(active / 2);
    if (next < minFloor) {
      this.dynamicCooldownMs = 0;
      this.dynamicCooldownUntilMs = -Infinity;
    } else {
      this.dynamicCooldownMs = next;
    }
  }
  /** 화이트리스트 GET 재시도에 사용할 지터 백오프 시간(ms)을 계산한다(닫힌 구간 [min, max] 보장). */
  computeRetryBackoffMs(): number {
    if (this.retryBackoffMaxMs <= 0) return 0;
    const span = this.retryBackoffMaxMs - this.retryBackoffMinMs;
    if (span <= 0) return this.retryBackoffMinMs;
    const raw = this.random();
    const normalized = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
    const candidate = this.retryBackoffMinMs + Math.floor(normalized * (span + 1));
    return Math.min(this.retryBackoffMaxMs, Math.max(this.retryBackoffMinMs, candidate));
  }
  limitRequestsFor(ms: number) {
    this.requestDeadline = Math.min(this.requestDeadline, this.monotonicNow() + ms);
    this.requestWallDeadline = Math.min(this.requestWallDeadline, Date.now() + ms);
  }
  private injection(): ConnectionState['injection'] {
    const c = this.credentials;
    const fields = { KIS_APP_KEY: c.key, KIS_APP_SECRET: c.secret, KIS_CANO: c.account, KIS_ACNT_PRDT_CD: c.product };
    const missing = (Object.keys(fields) as ConnectionState['injection']['missing']).filter(key => !fields[key].trim());
    return { phase: missing.length ? 'missing' : this.configured() ? 'present' : 'invalid', missing };
  }
  minimumRequestWaitMs() {
    const activeCooldown = this.currentDynamicCooldownMs();
    return Math.max(0, this.spacing + this.extraSpacingMs + activeCooldown - (this.monotonicNow() - this.lastCall));
  }
  private acquireSlotLease(priority: KisPriority, signal?: AbortSignal): KisSlotLease {
    signal?.throwIfAborted();
    if (this.laneOccupied[priority] >= this.laneCapacity[priority]) {
      throw new KisNotSent('KIS 요청 대기가 많습니다. 잠시 후 다시 확인하세요.', 'rate-limit');
    }
    this.laneOccupied[priority] += 1;
    let released = false;
    return {
      release: () => {
        if (!released) {
          released = true;
          this.laneOccupied[priority] = Math.max(0, this.laneOccupied[priority] - 1);
        }
      },
    };
  }
  private hasQueuedTasks(): boolean {
    return (
      this.authQueue.length > 0 ||
      this.lanes.P0.length > 0 ||
      this.lanes.P1.length > 0 ||
      this.lanes.P2.length > 0 ||
      this.lanes.P3.length > 0
    );
  }
  private isTaskStarved(entry: KisQueueTask, nowMono: number): boolean {
    return (
      entry.skippedCount >= this.starvationSkipLimit ||
      nowMono - entry.enqueuedAtMs >= this.starvationAgingMs
    );
  }
  /** 큐 상태를 변경하지 않고 현재 최우선 실행 후보와 기아 승격 여부를 미리 조회한다(`R2-M4` · `R3-M4`). */
  private peekNextTaskWithReason(): { task: KisQueueTask; promotedByAging: boolean } | undefined {
    if (this.authQueue.length > 0) {
      return { task: this.authQueue[0]!, promotedByAging: false };
    }
    const nowMono = this.monotonicNow();
    if (this.lanes.P0.length > 0 && this.consecutiveP0Dispatches < this.maxConsecutiveP0Burst) {
      return { task: this.lanes.P0[0]!, promotedByAging: false };
    }
    let starvedHead: KisQueueTask | undefined;
    for (const lane of PRIORITY_LANES) {
      const head = this.lanes[lane][0];
      if (!head || !this.isTaskStarved(head, nowMono)) continue;
      if (
        !starvedHead ||
        head.skippedCount > starvedHead.skippedCount ||
        (head.skippedCount === starvedHead.skippedCount && head.enqueuedAtMs < starvedHead.enqueuedAtMs)
      ) {
        starvedHead = head;
      }
    }
    if (starvedHead) {
      return { task: starvedHead, promotedByAging: true };
    }
    for (const lane of PRIORITY_LANES) {
      if (this.lanes[lane].length > 0) {
        return { task: this.lanes[lane][0]!, promotedByAging: false };
      }
    }
    return undefined;
  }
  private dequeueSpecificTask(target: KisQueueTask): boolean {
    const list = target.priority === 'AUTH' ? this.authQueue : this.lanes[target.priority];
    const idx = list.indexOf(target);
    if (idx >= 0) {
      list.splice(idx, 1);
      return true;
    }
    return false;
  }
  private selectNextTask(): KisQueueTask | undefined {
    // 1) /oauth2/tokenP 전용 경로는 4레인 큐 외부에서 최우선 처리(포화 중 토큰 만료 데드락 원천 차단)
    if (this.authQueue.length > 0) {
      return this.authQueue.shift();
    }

    const nowMono = this.monotonicNow();
    const bumpOtherLaneHeads = (chosenLane: KisPriority) => {
      for (const lane of PRIORITY_LANES) {
        if (lane !== chosenLane && this.lanes[lane].length > 0) {
          this.lanes[lane][0]!.skippedCount += 1;
        }
      }
    };

    // 2) 긴급 보호청산·취소(P0)는 연속 폭주 상한 이내에서 지연 없이 즉시 최우선 실행
    if (this.lanes.P0.length > 0 && this.consecutiveP0Dispatches < this.maxConsecutiveP0Burst) {
      const picked = this.lanes.P0.shift()!;
      this.consecutiveP0Dispatches += 1;
      bumpOtherLaneHeads('P0');
      return picked;
    }

    // 3) 기아 방지(Aging / 건너뜀 상한 도달): 가장 오래 굶주린 하위 레인 선두 항목 1건을 승격
    let starvedLane: KisPriority | undefined;
    let starvedHead: KisQueueTask | undefined;
    for (const lane of PRIORITY_LANES) {
      const head = this.lanes[lane][0];
      if (!head || !this.isTaskStarved(head, nowMono)) continue;
      if (
        !starvedHead ||
        head.skippedCount > starvedHead.skippedCount ||
        (head.skippedCount === starvedHead.skippedCount && head.enqueuedAtMs < starvedHead.enqueuedAtMs)
      ) {
        starvedLane = lane;
        starvedHead = head;
      }
    }
    if (starvedLane) {
      const picked = this.lanes[starvedLane].shift()!;
      this.consecutiveP0Dispatches = starvedLane === 'P0' ? 1 : 0;
      bumpOtherLaneHeads(starvedLane);
      return picked;
    }

    // 4) 기본 우선순위 순서(P0 > P1 > P2 > P3)
    for (const lane of PRIORITY_LANES) {
      if (this.lanes[lane].length > 0) {
        const picked = this.lanes[lane].shift()!;
        this.consecutiveP0Dispatches = lane === 'P0' ? this.consecutiveP0Dispatches + 1 : 0;
        bumpOtherLaneHeads(lane);
        return picked;
      }
    }
    return undefined;
  }
  private ensurePump(): void {
    if (this.pumpRunning || this.isShuttingDown()) return;
    this.pumpRunning = true;
    void this.drainQueue();
  }
  /**
   * 다음 송신 가능 시각(최소 요청 간격 + 동적 쿨다운)이 열릴 때까지 큐 항목을 인출하지 않고 대기한다.
   * 대기 도중 모든 큐 항목이 취소되거나 상위 우선순위 선점이 요청되면 타이머를 즉시 해제하고 복귀한다.
   */
  private async waitForPacingSlot(preemptSignal?: AbortSignal): Promise<void> {
    for (
      let wait = this.minimumRequestWaitMs();
      wait > 0 && this.hasQueuedTasks() && !this.isShuttingDown() && !preemptSignal?.aborted;
      wait = this.minimumRequestWaitMs()
    ) {
      await new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (preemptSignal) {
            preemptSignal.removeEventListener('abort', finish);
          }
          if (this.wakePacingWait === onQueueCheck) {
            this.wakePacingWait = undefined;
          }
          resolve();
        };
        const onQueueCheck = () => {
          if (!this.hasQueuedTasks() || this.isShuttingDown() || preemptSignal?.aborted) {
            finish();
          }
        };
        this.wakePacingWait = onQueueCheck;
        const sleepSlice =
          this.ipcCoordinator && !this.ipcCoordinator.isClosed() ? Math.min(wait, 80) : wait;
        const timer = setTimeout(finish, sleepSlice);
        if (preemptSignal) {
          if (preemptSignal.aborted) {
            finish();
            return;
          }
          preemptSignal.addEventListener('abort', finish, { once: true });
        }
      });
    }
  }
  private async drainQueue(): Promise<void> {
    try {
      // 동일 마이크로태스크 틱에 동시 유입된 요청들이 각 우선순위 레인에 정렬된 뒤 선출하도록 1회 양보
      await Promise.resolve();
      while (this.hasQueuedTasks() && !this.isShuttingDown()) {
        const preview = this.peekNextTaskWithReason();
        if (!preview) break;
        const candidate = preview.task;
        if (candidate.isCancelled()) {
          this.dequeueSpecificTask(candidate);
          continue;
        }

        // R2-M4 & R3-M4: IPC 슬롯 획득 완료 전까지 하위 우선순위 작업을 큐에서 인출·고정하지 않는다.
        // 비-aging 일반 대기 중 상위 우선순위(예: P0/AUTH)가 enqueue되면 즉시 깨어나 최상위 작업을 재선출하되,
        // 기아 방지(aging)로 승격된 항목 대기 중에는 새 P0가 무한 재선점하지 않도록 보호한다.
        const preemptController = new AbortController();
        const triggerPreempt = () => {
          if (!preemptController.signal.aborted) {
            preemptController.abort(new KisPumpPreemptedError());
          }
          this.wakePacingWait?.();
        };
        this.currentPumpWaitPriority = candidate.priority;
        this.currentPumpPromotedByAging = preview.promotedByAging;
        this.preemptPumpWait = triggerPreempt;

        let ipcSlotGranted = false;
        try {
          await this.waitForPacingSlot(preemptController.signal);
          if (this.isShuttingDown()) break;
          if (preemptController.signal.aborted || candidate.isCancelled()) {
            continue;
          }

          if (this.getIpc()) {
            const combinedSignals: AbortSignal[] = [preemptController.signal];
            if (candidate.signal) {
              combinedSignals.push(candidate.signal);
            }
            const slotWaitSignal = AbortSignal.any(combinedSignals);
            await this.waitForIpcTransmitSlot(
              candidate.priority,
              candidate.ipcTicket,
              slotWaitSignal,
              candidate.allowAuthP0Fallback,
              candidate.signal,
            );
            ipcSlotGranted = true;
          }
        } catch (slotErr) {
          if (this.isShuttingDown()) break;
          if (
            slotErr instanceof KisPumpPreemptedError ||
            (preemptController.signal.aborted && !candidate.signal?.aborted)
          ) {
            continue;
          }
          if (this.dequeueSpecificTask(candidate)) {
            candidate.failBeforeRun(slotErr);
          }
          continue;
        } finally {
          if (this.preemptPumpWait === triggerPreempt) {
            this.preemptPumpWait = undefined;
            this.currentPumpWaitPriority = null;
            this.currentPumpPromotedByAging = false;
          }
        }

        if (this.isShuttingDown()) break;
        const next = this.selectNextTask();
        if (!next) break;
        if (ipcSlotGranted && next !== candidate) {
          await candidate.ipcTicket?.rearmWaiting?.();
          await next.ipcTicket?.markInflight?.();
        }

        const wasAuth = next.priority === 'AUTH';
        this.activeTransportCount += 1;
        try {
          await next.run(ipcSlotGranted);
        } finally {
          this.activeTransportCount = Math.max(0, this.activeTransportCount - 1);
        }
        if (wasAuth) {
          for (let i = 0; i < 6; i++) {
            await Promise.resolve();
          }
        }
      }
    } finally {
      this.pumpRunning = false;
      if (this.hasQueuedTasks() && !this.isShuttingDown()) {
        this.ensurePump();
      }
    }
  }
  private enqueueTask<T>(
    priority: KisPriority | 'AUTH',
    lease: KisSlotLease | null,
    signal: AbortSignal | undefined,
    execute: (ipcSlotGranted: boolean) => Promise<T>,
    ipcMeta?: { ipcTicket?: KisIpcPacingTicket | null; allowAuthP0Fallback?: boolean },
  ): Promise<T> {
    if (this.isShuttingDown()) {
      lease?.release();
      return Promise.reject(new KisNotSent('KIS 클라이언트가 종료되었습니다.'));
    }
    if (signal?.aborted) {
      lease?.release();
      return Promise.reject(signal.reason);
    }
    return new Promise<T>((resolve, reject) => {
      let startedOrCancelled = false;
      let onAbort: (() => void) | undefined;
      const cancelOnClose = () => {
        if (startedOrCancelled) return;
        startedOrCancelled = true;
        detachAbort();
        const queueList = priority === 'AUTH' ? this.authQueue : this.lanes[priority];
        const idx = queueList.indexOf(entry);
        if (idx >= 0) queueList.splice(idx, 1);
        lease?.release();
        this.wakePacingWait?.();
        reject(new KisNotSent('KIS 클라이언트가 종료되었습니다.'));
      };
      const detachAbort = () => {
        this.queuedCancelCallbacks.delete(cancelOnClose);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };
      const entry: KisQueueTask = {
        priority,
        enqueuedAtMs: this.monotonicNow(),
        skippedCount: 0,
        ipcTicket: ipcMeta?.ipcTicket ?? null,
        allowAuthP0Fallback: ipcMeta?.allowAuthP0Fallback ?? false,
        signal,
        isCancelled: () => startedOrCancelled || Boolean(signal?.aborted) || this.isShuttingDown(),
        failBeforeRun: (err: unknown) => {
          if (startedOrCancelled) return;
          startedOrCancelled = true;
          detachAbort();
          lease?.release();
          reject(err);
        },
        run: async (ipcSlotGranted: boolean) => {
          if (startedOrCancelled) return;
          startedOrCancelled = true;
          detachAbort();
          if (this.isShuttingDown()) {
            lease?.release();
            reject(new KisNotSent('KIS 클라이언트가 종료되었습니다.'));
            return;
          }
          if (signal?.aborted) {
            lease?.release();
            reject(signal.reason);
            return;
          }
          try {
            resolve(await execute(ipcSlotGranted));
          } catch (err) {
            reject(err);
          }
        },
      };
      this.queuedCancelCallbacks.add(cancelOnClose);
      if (signal) {
        onAbort = () => {
          if (startedOrCancelled) return;
          startedOrCancelled = true;
          detachAbort();
          const queueList = priority === 'AUTH' ? this.authQueue : this.lanes[priority];
          const idx = queueList.indexOf(entry);
          if (idx >= 0) queueList.splice(idx, 1);
          lease?.release();
          this.wakePacingWait?.();
          reject(signal.reason);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (priority === 'AUTH') {
        this.authQueue.push(entry);
      } else {
        this.lanes[priority].push(entry);
      }
      if (
        this.currentPumpWaitPriority !== null &&
        priorityRank(priority) < priorityRank(this.currentPumpWaitPriority) &&
        (priority === 'AUTH' || !this.currentPumpPromotedByAging)
      ) {
        this.preemptPumpWait?.();
      }
      this.ensurePump();
    });
  }

  private effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal
      ? AbortSignal.any([this.clientShutdownController.signal, signal])
      : this.clientShutdownController.signal;
  }

  private async acquireIpcAdmission(
    priority: KisPriority,
    signal?: AbortSignal,
  ): Promise<KisIpcPacingTicket | null> {
    const ipc = this.getIpc();
    if (!ipc) return null;
    try {
      return await ipc.admitPacingRequest(
        priority,
        this.spacing + this.extraSpacingMs,
        this.effectiveSignal(signal),
      );
    } catch (err) {
      if (this.closed) {
        throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      }
      if (signal?.aborted) {
        throw signal.reason;
      }
      if (err instanceof KisIpcLowPriorityRejectedError) {
        throw new KisNotSent(err.message, 'rate-limit');
      }
      if (err instanceof KisIpcSecurityError || err instanceof KisIpcUnavailableError) {
        if (priority === 'P0') {
          this.logKisIpcWarning(
            {
              reason: err.reasonCode,
              detail: err.message,
              namespacePrefix: ipc.namespace.slice(0, 8),
            },
            { phase: 'pacing_admission', fallback: 'local_p0_queue' },
          );
          return {
            waiterId: null,
            mode: 'local_p0_fallback',
            release: async () => {},
          };
        }
        throw new KisNotSent(
          'KIS 프로세스 간 IPC 호출 예산을 확인할 수 없어 요청을 안전 차단했습니다.',
          'rate-limit',
        );
      }
      throw err;
    }
  }

  private async waitForIpcTransmitSlot(
    priority: KisPriority | 'AUTH',
    ipcTicket: KisIpcPacingTicket | null,
    waitSignal?: AbortSignal,
    allowAuthP0Fallback = false,
    callerSignal?: AbortSignal,
  ): Promise<void> {
    if (ipcTicket?.mode === 'local_p0_fallback') {
      return;
    }
    const ipc = this.getIpc();
    if (!ipc) return;
    try {
      await ipc.waitForTransmitSlot(
        priority,
        this.spacing + this.extraSpacingMs,
        ipcTicket,
        this.effectiveSignal(waitSignal),
      );
    } catch (err) {
      if (this.isShuttingDown()) {
        throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      }
      if (callerSignal?.aborted) {
        throw callerSignal.reason;
      }
      if (waitSignal?.aborted) {
        throw waitSignal.reason;
      }
      if (err instanceof KisIpcLowPriorityRejectedError || err instanceof KisIpcSlotWaitTimeoutError) {
        throw new KisNotSent(err.message, 'rate-limit');
      }
      if (err instanceof KisIpcSecurityError || err instanceof KisIpcUnavailableError) {
        if (priority === 'P0' || (priority === 'AUTH' && allowAuthP0Fallback)) {
          this.logKisIpcWarning(
            {
              reason: err.reasonCode,
              detail: err.message,
              namespacePrefix: ipc.namespace.slice(0, 8),
            },
            { phase: 'transmit_slot', fallback: 'local_p0_queue' },
          );
          for (let wait = this.minimumRequestWaitMs(); wait > 0; wait = this.minimumRequestWaitMs()) {
            await sleepWithSignal(wait, this.effectiveSignal(callerSignal ?? waitSignal));
          }
          return;
        }
        throw new KisNotSent(
          'KIS 프로세스 간 IPC 슬롯 상태를 확인할 수 없어 요청을 안전 차단했습니다.',
          'rate-limit',
        );
      }
      throw err;
    }
  }
  private async executeTransport(
    path: string,
    init: RequestInit,
    beforeSend?: BeforeSend,
    signal?: AbortSignal,
    attempt = 1,
    priority: KisPriority | 'AUTH' = 'P2',
    ipcTicket: KisIpcPacingTicket | null = null,
    allowAuthP0Fallback = false,
    ipcSlotAlreadyGranted = false,
    preSendOnlySignal?: AbortSignal,
    dispatchState?: KisDispatchState,
    requestId?: string,
  ) {
    if (this.isShuttingDown()) {
      throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    }
    const preSendMerged =
      signal && preSendOnlySignal
        ? AbortSignal.any([signal, preSendOnlySignal])
        : (signal ?? preSendOnlySignal);
    const waitSignal = this.effectiveSignal(preSendMerged);
    for (let wait = this.minimumRequestWaitMs(); wait > 0; wait = this.minimumRequestWaitMs()) {
      const sleepSlice =
        this.ipcCoordinator && !this.ipcCoordinator.isClosed() ? Math.min(wait, 80) : wait;
      await sleepWithSignal(sleepSlice, waitSignal);
    }
    if (this.isShuttingDown()) {
      throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    }
    preSendMerged?.throwIfAborted();
    if (priority === 'AUTH') {
      const preWindowRemaining = Math.min(
        this.requestDeadline - this.monotonicNow(),
        this.requestWallDeadline - Date.now(),
      );
      if (preWindowRemaining <= 0) {
        throw new KisNotSent('승인된 조회 시간이 종료되었습니다. 자동 재조회하지 마세요.');
      }
    }
    if (this.getIpc() && !ipcSlotAlreadyGranted) {
      await this.waitForIpcTransmitSlot(
        priority,
        ipcTicket,
        preSendMerged,
        allowAuthP0Fallback,
        preSendMerged,
      );
      if (this.isShuttingDown()) {
        throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      }
      preSendMerged?.throwIfAborted();
    }
    let requestSignal: AbortSignal | undefined;
    let timeoutSignal: AbortSignal | undefined;
    const checkRequestWindow = () => {
      if (this.isShuttingDown()) {
        throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      }
      preSendMerged?.throwIfAborted();
      const remaining = Math.min(this.requestDeadline - this.monotonicNow(), this.requestWallDeadline - Date.now());
      if (remaining <= 0) throw new KisNotSent('승인된 조회 시간이 종료되었습니다. 자동 재조회하지 마세요.');
      const timeout = AbortSignal.timeout(Math.max(1, Math.floor(Math.min(this.requestSeconds * 1000, remaining))));
      timeoutSignal = timeout;
      requestSignal = signal
        ? AbortSignal.any([this.clientShutdownController.signal, signal, timeout])
        : AbortSignal.any([this.clientShutdownController.signal, timeout]);
    };
    // A strategy checks the transport deadline under the same SQLite lock as its dispatch marker.
    beforeSend?.(checkRequestWindow);
    if (!requestSignal) checkRequestWindow();
    const activeReqSignal = requestSignal!;
    const targetUrl = this.baseOrigin + path;
    const parsedTarget = new URL(targetUrl);
    if (!path.startsWith('/') || path.startsWith('//') || parsedTarget.origin !== this.baseOrigin) {
      throw new Error('비허용 KIS 요청 경로입니다.');
    }
    assertPaperKisRestEndpoint(targetUrl);
    const endpoint = parsedTarget.pathname;
    const isAuthEndpoint = endpoint === '/oauth2/tokenP' || endpoint === '/oauth2/Approval';
    const effectiveMethod = (init.method ?? 'GET').toUpperCase();
    const rawTrId = new Headers(init.headers).get('tr_id') ?? undefined;
    const requestTrId = rawTrId && /^(?:VTTC|FHKST)[A-Z0-9]+$/.test(rawTrId) ? rawTrId : undefined;
    const canClassifyAuthExpired =
      effectiveMethod === 'GET' && isRetryableIdempotentGet(effectiveMethod, endpoint, requestTrId);
    // R3-B1: 주문·취소 POST 등 비멱등 모호 송신 경로는 실제 HTTP 발사(httpDispatchStarted === true) 이후 close()가 호출되더라도
    // 절대 KisNotSent로 오분류하지 않고 KisFailure('network' -> 원장 unknown 보존)를 던진다(관측 콜백·상태 변경·IPC 쓰기 0회는 유지).
    const preserveAmbiguousSendOnClose = !isAuthEndpoint && !canClassifyAuthExpired;
    let httpDispatchStarted = false;
    const throwCloseAfterTransportDecision = (): never => {
      if (preserveAmbiguousSendOnClose && httpDispatchStarted) {
        throw new KisFailure(
          'KIS 클라이언트 종료로 주문·취소 전송 결과를 확정할 수 없습니다. 주문내역 대조 전까지 재전송하지 마세요.',
          'network',
          {
            endpoint,
            ...(requestTrId ? { trId: requestTrId } : {}),
          },
        );
      }
      throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    };
    const options: RequestInit = { ...init, redirect: 'error', signal: activeReqSignal };
    const transportStartedMonoMs = this.monotonicNow();
    const currentElapsedMs = () => Math.max(0, Math.round(this.monotonicNow() - transportStartedMonoMs));
    let response: Response;
    try {
      let pendingResponse: Promise<Response>;
      httpDispatchStarted = true;
      if (dispatchState) {
        dispatchState.transportStarted = true;
      }
      try { pendingResponse = this.transport(targetUrl, options); }
      finally { this.lastCall = this.monotonicNow(); }
      response = await within(pendingResponse, activeReqSignal);
    }
    catch (transportErr) {
      if (this.isShuttingDown()) {
        throwCloseAfterTransportDecision();
      }
      const isTimeout =
        Boolean(timeoutSignal?.aborted) ||
        (!signal?.aborted &&
          transportErr !== null &&
          typeof transportErr === 'object' &&
          (transportErr as { name?: unknown }).name === 'TimeoutError');
      const reason: KisApiErrorReason =
        signal?.aborted && !timeoutSignal?.aborted
          ? 'caller_abort'
          : isTimeout
            ? 'timeout'
            : signal?.aborted
              ? 'caller_abort'
              : 'transport_error';
      const summary = isAuthEndpoint
        ? undefined
        : reason === 'timeout'
          ? 'TimeoutError: KIS 모의 서버 통신 시간 초과'
          : reason === 'caller_abort'
            ? 'AbortError: 호출자 요청 취소'
            : 'TransportError: KIS 모의 서버 네트워크 연결 실패';
      this.logKisError({
        trId: requestTrId,
        endpoint,
        httpStatus: null,
        kind: 'network',
        reason,
        elapsedMs: currentElapsedMs(),
        attempt,
        requestId,
        msgSummary: summary,
      });
      if (preserveAmbiguousSendOnClose && signal?.aborted) {
        throw new KisFailure(
          '호출자 취소로 주문·취소 전송 결과를 확정할 수 없습니다. 주문내역 대조 전까지 재전송하지 마세요.',
          'network',
          {
            endpoint,
            ...(requestTrId ? { trId: requestTrId } : {}),
          },
        );
      }
      const msg = 'KIS 모의 서버 통신 실패 또는 시간 초과입니다. 실전 서버로 대체하지 않습니다.';
      this.recordCircuitFailure({ kind: 'network', endpoint, message: msg });
      throw new KisFailure(msg, 'network', {
        endpoint,
        ...(requestTrId ? { trId: requestTrId } : {}),
      });
    }
    if (this.isShuttingDown()) {
      throwCloseAfterTransportDecision();
    }
    if (
      response.status === 401 &&
      canClassifyAuthExpired &&
      !response.headers.get('content-type')?.includes('json')
    ) {
      this.logKisError({
        trId: requestTrId,
        endpoint,
        httpStatus: response.status,
        kind: 'expired',
        reason: 'auth_expired',
        elapsedMs: currentElapsedMs(),
        attempt,
        requestId,
      });
      throw new KisAuthExpired('KIS 모의 인증이 만료되거나 거부되었습니다.', {
        httpStatus: response.status,
        endpoint,
        ...(requestTrId ? { trId: requestTrId } : {}),
      });
    }
    const byteCap = response.ok ? this.maxResponseBytes : this.maxErrorResponseBytes;
    let rawText = '';
    let bodyTruncated = false;
    try {
      const readRes = await readLimitedText(response, byteCap, activeReqSignal);
      rawText = readRes.text;
      bodyTruncated = readRes.truncated;
    }
    catch (streamErr) {
      if (this.isShuttingDown()) {
        throwCloseAfterTransportDecision();
      }
      const isStreamTimeout =
        Boolean(timeoutSignal?.aborted) ||
        (!signal?.aborted &&
          streamErr !== null &&
          typeof streamErr === 'object' &&
          (streamErr as { name?: unknown }).name === 'TimeoutError');
      const reason: KisApiErrorReason =
        signal?.aborted && !timeoutSignal?.aborted
          ? 'caller_abort'
          : isStreamTimeout
            ? 'body_stream_timeout'
            : signal?.aborted
              ? 'caller_abort'
              : 'body_stream_error';
      const summary = isAuthEndpoint
        ? undefined
        : reason === 'body_stream_timeout'
          ? 'TimeoutError: KIS 모의 응답 스트림 수신 시간 초과'
          : reason === 'caller_abort'
            ? 'AbortError: 호출자 응답 수신 취소'
            : 'StreamError: KIS 모의 응답 스트림 수신 중단';
      this.logKisError({
        trId: requestTrId,
        endpoint,
        httpStatus: response.status,
        kind: 'network',
        reason,
        elapsedMs: currentElapsedMs(),
        attempt,
        requestId,
        msgSummary: summary,
      });
      if (preserveAmbiguousSendOnClose && signal?.aborted) {
        throw new KisFailure(
          '호출자 취소로 주문·취소 응답 수신 결과를 확정할 수 없습니다. 주문내역 대조 전까지 재전송하지 마세요.',
          'network',
          {
            httpStatus: response.status,
            endpoint,
            ...(requestTrId ? { trId: requestTrId } : {}),
          },
        );
      }
      const msg = 'KIS 모의 응답 수신 실패 또는 시간 초과입니다.';
      this.recordCircuitFailure({ kind: 'network', endpoint, httpStatus: response.status, message: msg });
      throw new KisFailure(msg, 'network', {
        httpStatus: response.status,
        endpoint,
        ...(requestTrId ? { trId: requestTrId } : {}),
      });
    }
    if (this.isShuttingDown()) {
      throwCloseAfterTransportDecision();
    }
    if (response.ok && bodyTruncated) {
      const summary = isAuthEndpoint ? undefined : this.summarizeUpstreamBody(undefined, rawText);
      this.logKisError({
        trId: requestTrId,
        endpoint,
        httpStatus: response.status,
        kind: 'contract',
        reason: 'invalid_contract',
        elapsedMs: currentElapsedMs(),
        attempt,
        requestId,
        msgSummary: summary,
      });
      throw new KisFailure('KIS 응답 본문이 허용 크기를 초과했습니다.', 'contract', {
        httpStatus: response.status,
        endpoint,
        ...(requestTrId ? { trId: requestTrId } : {}),
        ...(summary ? { detail: summary } : {}),
      });
    }
    let data: unknown;
    if (rawText.trim().length > 0) {
      try { data = JSON.parse(rawText); }
      catch {
        if (response.ok) {
          const summary = isAuthEndpoint ? undefined : this.summarizeUpstreamBody(undefined, rawText);
          this.logKisError({
            trId: requestTrId,
            endpoint,
            httpStatus: response.status,
            kind: 'contract',
            reason: 'invalid_contract',
            elapsedMs: currentElapsedMs(),
            attempt,
            requestId,
            msgSummary: summary,
          });
          throw new KisFailure('KIS 응답 형식이 JSON이 아닙니다.', 'contract', {
            httpStatus: response.status,
            endpoint,
            ...(requestTrId ? { trId: requestTrId } : {}),
            ...(summary ? { detail: summary } : {}),
          });
        }
      }
    } else if (response.ok) {
      this.logKisError({
        trId: requestTrId,
        endpoint,
        httpStatus: response.status,
        kind: 'contract',
        reason: 'invalid_contract',
        elapsedMs: currentElapsedMs(),
        attempt,
        requestId,
      });
      throw new KisFailure('KIS 응답 형식이 JSON이 아닙니다.', 'contract', {
        httpStatus: response.status,
        endpoint,
        ...(requestTrId ? { trId: requestTrId } : {}),
      });
    }
    if (response.ok && (data === null || typeof data !== 'object' || Array.isArray(data))) {
      const summary = isAuthEndpoint ? undefined : this.summarizeUpstreamBody(undefined, rawText);
      this.logKisError({
        trId: requestTrId,
        endpoint,
        httpStatus: response.status,
        kind: 'contract',
        reason: 'invalid_contract',
        elapsedMs: currentElapsedMs(),
        attempt,
        requestId,
        msgSummary: summary,
      });
      throw new KisFailure('KIS 응답 형식이 JSON 객체가 아닙니다.', 'contract', {
        httpStatus: response.status,
        endpoint,
        ...(requestTrId ? { trId: requestTrId } : {}),
        ...(summary ? { detail: summary } : {}),
      });
    }
    const body = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    const code = 'msg_cd' in body ? body.msg_cd : 'error_code' in body ? body.error_code : undefined;
    const normalizedCode = typeof code === 'string' ? code.trim() : undefined;
    // 인증 경로(/oauth2/tokenP, /oauth2/Approval)는 확인된 공식 KIS 오류 코드 allowlist 외의 미등록 코드를 UNKNOWN_AUTH_ERROR로 치환한다(R3-M2).
    const safeMsgCode = isAuthEndpoint
      ? normalizedCode && normalizedCode.length > 0
        ? ALLOWED_KIS_AUTH_ERROR_CODES.has(normalizedCode)
          ? (this.extractSafeCode(normalizedCode) ?? UNKNOWN_AUTH_ERROR_CODE)
          : UNKNOWN_AUTH_ERROR_CODE
        : undefined
      : this.extractSafeCode(normalizedCode);
    const msgSummary = isAuthEndpoint ? undefined : this.summarizeUpstreamBody(body, rawText);
    const isTpsRateLimited = normalizedCode !== undefined && RATE_LIMIT_TPS_CODES.has(normalizedCode);
    const rateLimited = isTpsRateLimited || normalizedCode === 'EGW00133' || response.status === 429;
    const authKeyDenied = normalizedCode === 'EGW00103' || normalizedCode === 'EGW00105';
    const denied =
      (normalizedCode !== undefined && AUTH_DENIED_CODES.has(normalizedCode)) ||
      response.status === 401 ||
      response.status === 403;
    if (isTpsRateLimited) {
      if (this.isShuttingDown()) {
        throwCloseAfterTransportDecision();
      }
      this.applyRateLimitCooldown();
      if (
        !this.isShuttingDown() &&
        this.ipcCoordinator &&
        !this.ipcCoordinator.isClosed() &&
        this.rateLimitCooldownMs > 0
      ) {
        await this.ipcCoordinator.recordRateLimitCooldown(
          this.rateLimitCooldownMs,
          this.rateLimitCooldownTtlMs,
          this.spacing + this.extraSpacingMs,
        );
      }
      if (this.isShuttingDown()) {
        throwCloseAfterTransportDecision();
      }
    }
    const meta: KisFailureMeta = {
      httpStatus: response.status,
      ...(safeMsgCode ? { code: safeMsgCode } : {}),
      ...(requestTrId ? { trId: requestTrId } : {}),
      endpoint,
      ...(!isAuthEndpoint && msgSummary ? { detail: msgSummary } : {}),
    };
    if (!response.ok) {
      const elapsedMs = currentElapsedMs();
      if (!rateLimited && canClassifyAuthExpired && normalizedCode === 'EGW00123') {
        this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind: 'expired', reason: 'auth_expired', elapsedMs, attempt, requestId, msgSummary });
        throw new KisAuthExpired('KIS 모의 인증이 만료되었습니다 (EGW00123).', meta);
      }
      if (!rateLimited && canClassifyAuthExpired && response.status === 401 && !authKeyDenied) {
        this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind: 'expired', reason: 'auth_expired', elapsedMs, attempt, requestId, msgSummary });
        throw new KisAuthExpired('KIS 모의 인증이 만료되거나 거부되었습니다.', meta);
      }
      const kind: ConnectionFailure['kind'] = rateLimited ? 'rate-limit' : denied ? 'permission' : 'upstream';
      const codeTag = safeMsgCode ? ` (${safeMsgCode})` : '';
      const guidance = rateLimited
        ? '호출 제한 후 잠시 기다려 다시 확인하세요.'
        : denied
          ? '모의 키·서비스 권한을 확인하세요.'
          : '서비스 상태를 확인하고 다시 조회하세요.';
      this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind, reason: 'http_status_error', elapsedMs, attempt, requestId, msgSummary });
      const errMessage = `KIS 모의 API가 HTTP ${response.status}로 거부했습니다${codeTag}. ${guidance}`;
      this.recordCircuitFailure({ kind, endpoint, httpStatus: response.status, message: errMessage });
      throw new KisFailure(errMessage, kind, meta);
    }
    const isOrderMutationEndpoint = effectiveMethod === 'POST' && !isAuthEndpoint;
    const hasRtCdField = 'rt_cd' in body;
    const hasErrorCodeField = (effectiveMethod !== 'POST' || isAuthEndpoint) && 'error_code' in body;
    if (hasRtCdField && body.rt_cd !== '0') {
      const elapsedMs = currentElapsedMs();
      const rawRtCd = body.rt_cd;
      const rawMsgCd = body.msg_cd;
      const rawMsg1 = body.msg1;
      // 주문·취소 POST는 strict allowlist 구조 검증을 통과한 경우에만 KisRejected로 인정하고,
      // 그 외 모든 미지 키·중첩 구조·모순 응답은 계약 오류(KisFailure -> 원장 unknown)로 보존한다(R4-B1).
      const validRtCd = rawRtCd === '1';
      const validMsgCd =
        typeof rawMsgCd === 'string' &&
        rawMsgCd.trim().length > 0 &&
        /^[A-Za-z0-9_-]{1,30}$/.test(rawMsgCd.trim());
      const validMsg1 = rawMsg1 === undefined || rawMsg1 === null || typeof rawMsg1 === 'string';
      const validRejectionContract = isOrderMutationEndpoint
        ? isValidOrderMutationRejectionBody(data)
        : validRtCd && validMsgCd && validMsg1;
      if (!validRejectionContract) {
        this.logKisError({
          trId: requestTrId,
          endpoint,
          httpStatus: response.status,
          msgCode: safeMsgCode,
          kind: 'contract',
          reason: 'invalid_contract',
          elapsedMs,
          attempt,
          requestId,
          msgSummary,
        });
        throw new KisFailure('KIS 응답의 결과 코드(rt_cd/msg_cd) 계약을 확인할 수 없습니다.', 'contract', meta);
      }
      if (!rateLimited && canClassifyAuthExpired && normalizedCode === 'EGW00123') {
        this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind: 'expired', reason: 'auth_expired', elapsedMs, attempt, requestId, msgSummary });
        throw new KisAuthExpired('KIS 모의 인증이 만료되었습니다 (EGW00123).', meta);
      }
      const safeCode = safeMsgCode ?? 'UNKNOWN';
      const kind: ConnectionFailure['kind'] = rateLimited ? 'rate-limit' : denied ? 'permission' : 'rejected';
      const codeTag = safeMsgCode ? ` (${safeMsgCode})` : '';
      this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind, reason: 'kis_rejected', elapsedMs, attempt, requestId, msgSummary });
      const rejectMessage = rateLimited
        ? `KIS 모의 호출 한도를 초과했습니다${codeTag}. 잠시 후 다시 확인하세요.`
        : denied
          ? `KIS 모의 인증·권한이 거부되었습니다${codeTag}. 모의 계좌·키·서비스 신청을 확인하세요.`
          : `KIS 모의 요청 거부 (${safeCode}). 모의 계좌·키·이용 가능 시간을 확인하세요.`;
      this.recordCircuitFailure({ kind, endpoint, httpStatus: response.status, message: rejectMessage });
      throw new KisRejected(
        rejectMessage,
        kind,
        meta,
      );
    }
    if (hasErrorCodeField) {
      const elapsedMs = currentElapsedMs();
      const rawErrorCode = body.error_code;
      const validErrorCode =
        typeof rawErrorCode === 'string' &&
        rawErrorCode.trim().length > 0 &&
        /^[A-Za-z0-9_-]{1,30}$/.test(rawErrorCode.trim());
      if (!validErrorCode) {
        this.logKisError({
          trId: requestTrId,
          endpoint,
          httpStatus: response.status,
          msgCode: safeMsgCode,
          kind: 'contract',
          reason: 'invalid_contract',
          elapsedMs,
          attempt,
          requestId,
          msgSummary,
        });
        throw new KisFailure('KIS 응답의 오류 코드(error_code) 계약을 확인할 수 없습니다.', 'contract', meta);
      }
      if (!rateLimited && canClassifyAuthExpired && normalizedCode === 'EGW00123') {
        this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind: 'expired', reason: 'auth_expired', elapsedMs, attempt, requestId, msgSummary });
        throw new KisAuthExpired('KIS 모의 인증이 만료되었습니다 (EGW00123).', meta);
      }
      const safeCode = safeMsgCode ?? 'UNKNOWN';
      const kind: ConnectionFailure['kind'] = rateLimited ? 'rate-limit' : denied ? 'permission' : 'rejected';
      const codeTag = safeMsgCode ? ` (${safeMsgCode})` : '';
      this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind, reason: 'kis_rejected', elapsedMs, attempt, requestId, msgSummary });
      const rejectMessage = rateLimited
        ? `KIS 모의 호출 한도를 초과했습니다${codeTag}. 잠시 후 다시 확인하세요.`
        : denied
          ? `KIS 모의 인증·권한이 거부되었습니다${codeTag}. 모의 계좌·키·서비스 신청을 확인하세요.`
          : `KIS 모의 요청 거부 (${safeCode}). 모의 계좌·키·이용 가능 시간을 확인하세요.`;
      this.recordCircuitFailure({ kind, endpoint, httpStatus: response.status, message: rejectMessage });
      throw new KisRejected(
        rejectMessage,
        kind,
        meta,
      );
    }
    if (this.isShuttingDown()) {
      throwCloseAfterTransportDecision();
    }
    this.decayRateLimitCooldown();
    if (
      !this.isShuttingDown() &&
      this.ipcCoordinator &&
      !this.ipcCoordinator.isClosed() &&
      this.rateLimitCooldownMs > 0
    ) {
      await this.ipcCoordinator.decayRateLimitCooldown(this.rateLimitCooldownMs);
    }
    if (this.isShuttingDown()) {
      throwCloseAfterTransportDecision();
    }
    this.consecutiveCircuitFailures = 0;
    this.circuitOpenUntilMs = -Infinity;
    return { response, data, elapsedMs: currentElapsedMs() };
  }
  private async sendAuthToken(
    path: string,
    init: RequestInit,
    beforeSend?: BeforeSend,
    preSendSignal?: AbortSignal,
    allowP0Fallback = false,
    skipIpcSlot = false,
  ) {
    if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    preSendSignal?.throwIfAborted();
    const fallbackMarker: KisIpcPacingTicket | null = skipIpcSlot
      ? { waiterId: null, mode: 'local_p0_fallback', release: async () => {} }
      : null;
    const job = this.enqueueTask(
      'AUTH',
      null,
      preSendSignal,
      (ipcSlotGranted) =>
        this.executeTransport(
          path,
          init,
          beforeSend,
          undefined,
          1,
          'AUTH',
          fallbackMarker,
          allowP0Fallback,
          ipcSlotGranted,
          preSendSignal,
        ),
      { ipcTicket: fallbackMarker, allowAuthP0Fallback: allowP0Fallback },
    );
    return job;
  }
  private normalizeMutationDispatchError(
    error: unknown,
    dispatchState: KisDispatchState,
    endpoint: string,
    signal?: AbortSignal,
    trId?: string,
  ): unknown {
    const meta: KisFailureMeta = {
      endpoint,
      ...(trId ? { trId } : {}),
    };
    if (dispatchState.transportStarted) {
      if (error instanceof KisFailure && !(error instanceof KisNotSent)) {
        return error;
      }
      return new KisFailure(
        this.isShuttingDown()
          ? 'KIS 클라이언트 종료로 주문·취소 전송 결과를 확정할 수 없습니다. 주문내역 대조 전까지 재전송하지 마세요.'
          : '호출자 취소 또는 통신 중단으로 주문·취소 전송 결과를 확정할 수 없습니다. 주문내역 대조 전까지 재전송하지 마세요.',
        'network',
        meta,
      );
    }
    if (error instanceof KisNotSent) {
      return error;
    }
    if (this.isShuttingDown()) {
      return new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    }
    if (isAbortLikeError(error, signal)) {
      const reasonText =
        error instanceof Error && error.message.trim().length > 0
          ? ` (${error.message.trim()})`
          : '';
      return new KisNotSent(`송신 개시 전 요청이 취소되었습니다${reasonText}.`);
    }
    return error;
  }

  private async send(
    path: string,
    init: RequestInit,
    beforeSend?: BeforeSend,
    signal?: AbortSignal,
    attempt = 1,
    priority: KisPriority = 'P2',
    existingLease?: KisSlotLease,
    existingIpcTicket?: KisIpcPacingTicket | null,
    dispatchState?: KisDispatchState,
    requestId?: string,
  ) {
    if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    signal?.throwIfAborted();
    const lease = existingLease ?? this.acquireSlotLease(priority, signal);
    let ownedIpcTicket: KisIpcPacingTicket | null = null;
    try {
      const ipcTicket =
        existingIpcTicket !== undefined
          ? existingIpcTicket
          : this.getIpc()
            ? (ownedIpcTicket = await this.acquireIpcAdmission(priority, signal))
            : null;
      const job = this.enqueueTask(
        priority,
        lease,
        signal,
        (ipcSlotGranted) =>
          this.executeTransport(
            path,
            init,
            beforeSend,
            signal,
            attempt,
            priority,
            ipcTicket,
            false,
            ipcSlotGranted,
            undefined,
            dispatchState,
            requestId,
          ),
        { ipcTicket },
      );
      if (dispatchState) {
        const rawTrId = new Headers(init.headers).get('tr_id') ?? undefined;
        const safeTrId = rawTrId && /^(?:VTTC|FHKST)[A-Z0-9]+$/.test(rawTrId) ? rawTrId : undefined;
        job.catch(() => {});
        try {
          return await withinWhenNotDispatched(job, signal, dispatchState);
        } catch (err) {
          throw this.normalizeMutationDispatchError(err, dispatchState, path, signal, safeTrId);
        }
      }
      return await within(job, signal);
    } finally {
      if (ownedIpcTicket && !this.isShuttingDown()) {
        await ownedIpcTicket.release();
      }
      if (!existingLease) {
        lease.release();
      }
    }
  }
  private async request(
    path: string,
    tr: string,
    params: Record<string, string>,
    post = false,
    continuation = '',
    beforeSend?: BeforeSend,
    signal?: AbortSignal,
    priority: KisPriority = 'P2',
    externalDispatchState?: KisDispatchState,
    requestId?: string,
  ) {
    const mutationDispatchState = post ? (externalDispatchState ?? { transportStarted: false }) : undefined;
    const safeTr = assertPaperKisTrId(tr);
    try {
      if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      signal?.throwIfAborted();
      if (!this.configured()) {
        const cfgError = new KisFailure(
          'KIS 모의 환경변수가 없거나 계좌 형식이 올바르지 않습니다. Infisical 주입을 확인하세요.',
          this.injection().phase === 'missing' ? 'missing' : 'invalid',
        );
        if (post) throw new KisNotSent('인증을 완료하지 못해 주문을 보내지 않았습니다.');
        throw cfgError;
      }
      const lease = this.acquireSlotLease(priority, signal);
      let ipcTicket: KisIpcPacingTicket | null = null;
      try {
        if (this.getIpc()) {
          ipcTicket = await this.acquireIpcAdmission(priority, signal);
        }
        const allowP0LocalFallback = priority === 'P0' && ipcTicket?.mode === 'local_p0_fallback';
        const method = post ? 'POST' : 'GET';
        const canRetryIdempotentGet = !post && isRetryableIdempotentGet(method, path, safeTr);
        // 업무 GET 시도 상한은 MAX_TOTAL_READ_ATTEMPTS(3회), 최초 tokenP 취득·업무 GET·만료 갱신 tokenP를 모두 합산한
        // 단일 읽기 호출의 총 HTTP 전송 예산은 MAX_TOTAL_READ_HTTP_TRANSMISSIONS(4회)며,
        // 오직 ensureToken/refreshToken이 단일 시계 판정으로 반환한 실제 httpCost로만 차감한다(R4-M1).
        const maxTotalAttempts = post ? 1 : MAX_TOTAL_READ_ATTEMPTS;
        let remainingHttpBudget = post ? Number.POSITIVE_INFINITY : MAX_TOTAL_READ_HTTP_TRANSMISSIONS;

        let token: string;
        let committedAuthFailureCost: 0 | 1 = 0;
        try {
          const initialAuth = await this.ensureToken({
            signal,
            remainingHttpBudget,
            priority,
            allowP0LocalFallback,
            onHttpCommitted: (cost) => {
              committedAuthFailureCost = cost;
            },
          });
          remainingHttpBudget -= initialAuth.httpCost;
          token = initialAuth.token;
        } catch (error) {
          remainingHttpBudget -= committedAuthFailureCost;
          if (post) throw new KisNotSent('인증을 완료하지 못해 주문을 보내지 않았습니다.');
          throw error;
        }

        let authRetries = 0;
        let transientRetries = 0;
        let attempt = 0;

        const send = (value: string, currentAttempt: number) => this.send(path + (post ? '' : '?' + new URLSearchParams(params)), {
          method,
          headers: { 'Content-Type': 'application/json', authorization: `Bearer ${value}`, appkey: this.credentials.key, appsecret: this.credentials.secret, tr_id: safeTr, tr_cont: continuation, custtype: 'P' },
          ...(post ? { body: JSON.stringify(params) } : {}),
        }, beforeSend, signal, currentAttempt, priority, lease, ipcTicket, mutationDispatchState, requestId);

        while (attempt < maxTotalAttempts && remainingHttpBudget >= 1) {
          attempt += 1;
          remainingHttpBudget -= 1;
          try {
            return await send(token, attempt);
          } catch (error) {
            if (mutationDispatchState) {
              throw this.normalizeMutationDispatchError(error, mutationDispatchState, path, signal, safeTr);
            }
            if (this.isShuttingDown()) {
              if (error instanceof KisFailure && !(error instanceof KisNotSent)) {
                throw error;
              }
              throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
            }
            // POST 요청은 HTTP 500/502/503, EGW00201/EGW00215, 타임아웃, 인증 오류 등 어떤 경우에도 절대 재시도하지 않는다.
            if (post) throw error;

          if (canRetryIdempotentGet && error instanceof KisAuthExpired) {
            if (authRetries >= 1 || attempt >= maxTotalAttempts || remainingHttpBudget < 1 || signal?.aborted) {
              if (this.token?.value === token) {
                this.invalidateExpiredToken(token, error);
              }
              const ipc = this.ipcCoordinator && !this.ipcCoordinator.isClosed() ? this.ipcCoordinator : null;
              if (ipc) {
                const cas = await ipc.invalidateSharedTokenIfMatch(token);
                if (cas.replacement) {
                  this.applySharedTokenHit(cas.replacement);
                }
              }
              throw error;
            }
            authRetries += 1;
            let renewalCommittedCost: 0 | 1 = 0;
            try {
              // 재조회 GET 1회분 예산을 남겨둔 나머지 예산(remainingHttpBudget - 1) 안에서만 신규/합류 tokenP를 허용한다.
              const refreshed = await this.refreshToken(token, error, {
                signal,
                remainingHttpBudget: remainingHttpBudget - 1,
                priority,
                allowP0LocalFallback,
                onHttpCommitted: (cost) => {
                  renewalCommittedCost = cost;
                },
              });
              remainingHttpBudget -= refreshed.httpCost;
              token = refreshed.token;
            } catch (refreshErr) {
              remainingHttpBudget -= renewalCommittedCost;
              if (refreshErr instanceof KisHttpBudgetExhaustedError) {
                throw error;
              }
              throw refreshErr;
            }
            continue;
          }

          if (
            canRetryIdempotentGet &&
            transientRetries < 1 &&
            attempt < maxTotalAttempts &&
            remainingHttpBudget >= 1 &&
            !signal?.aborted &&
            isRetryableReadFailure(error)
          ) {
            const remainingDeadline = Math.min(
              this.requestDeadline - this.monotonicNow(),
              this.requestWallDeadline - Date.now(),
            );
            if (remainingDeadline <= 0) throw error;
            transientRetries += 1;
            const backoffMs = this.computeRetryBackoffMs();
            if (backoffMs > 0) {
              const boundedBackoff = Math.min(backoffMs, Math.max(1, Math.floor(remainingDeadline)));
              await sleepWithSignal(boundedBackoff, this.effectiveSignal(signal));
            }
            if (this.closed) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
            signal?.throwIfAborted();
            continue;
          }

          throw error;
        }
      }
      throw new KisFailure('KIS 모의 요청 재시도 상한에 도달했습니다.', 'upstream', {
        trId: safeTr,
        endpoint: path,
      });
      } finally {
        if (ipcTicket && !this.isShuttingDown()) {
          await ipcTicket.release();
        }
        lease.release();
      }
    } catch (outerErr) {
      if (mutationDispatchState) {
        throw this.normalizeMutationDispatchError(outerErr, mutationDispatchState, path, signal, safeTr);
      }
      throw outerErr;
    }
  }
  private accountParams() { return { CANO: this.credentials.account, ACNT_PRDT_CD: this.credentials.product }; }
  async quote(code: string, fresh: boolean | 'identified' = false, signal?: AbortSignal): Promise<KisQuote> {
    if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    signal?.throwIfAborted();
    const cached = this.quotes.get(code);
    if (!fresh && cached && this.safeNowMs() - Date.parse(cached.receivedAt) < QUOTE_REFRESH_MS) return cached;
    const pending = this.quoteRequests.get(code);
    if (!fresh && pending) return within(pending, signal);
    const request = this.loadQuote(code, fresh === 'identified', fresh ? signal : undefined);
    if (!fresh) this.quoteRequests.set(code, request);
    try {
      const quote = await within(request, signal);
      if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      if (this.quotes.size >= 100) this.quotes.delete(this.quotes.keys().next().value!);
      this.quotes.set(code, quote); return quote;
    } finally { if (!fresh) this.quoteRequests.delete(code); }
  }
  private async loadQuote(code: string, requireIdentity: boolean, signal?: AbortSignal): Promise<KisQuote> {
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-price', 'FHKST01010100', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code }, false, '', undefined, signal, 'P2');
    const parsed = z.object({ rt_cd: z.unknown().optional(), output: z.object({ stck_prpr: amount, prdy_ctrt: z.string().regex(/^-?\d+(\.\d+)?$/).transform(Number).refine(Number.isFinite), stck_mxpr: amount, stck_llam: amount, aspr_unit: amount, temp_stop_yn: z.enum(['Y', 'N']), acml_vol: amount.refine(Number.isSafeInteger).optional(), bstp_kor_isnm: z.string().optional(), sltr_yn: z.enum(['Y', 'N']).optional(), stck_shrn_iscd: z.string().optional() }).passthrough() }).safeParse(data);
    if (!parsed.success || parsed.data.output.stck_prpr <= 0 || (parsed.data.output.stck_shrn_iscd !== undefined && parsed.data.output.stck_shrn_iscd !== code)) throw new Error('KIS 현재가 응답을 확인할 수 없습니다.');
    const q = parsed.data.output as Record<string, unknown> & typeof parsed.data.output;
    if (requireIdentity && (parsed.data.rt_cd !== '0' || q.stck_shrn_iscd !== code)) throw new Error('KIS 시세의 성공 코드·응답 종목을 확인하세요.');
    return {
      code,
      price: q.stck_prpr,
      change: q.prdy_ctrt,
      upper: q.stck_mxpr,
      lower: q.stck_llam,
      tickSize: q.aspr_unit,
      stopped: q.temp_stop_yn === 'Y',
      receivedAt: new Date(this.safeNowMs()).toISOString(),
      volume: q.acml_vol,
      sector: q.bstp_kor_isnm,
      liquidation: q.sltr_yn === undefined ? undefined : q.sltr_yn === 'Y',
      marketCapEok: parseKisNullableNonNegativeFloat(q.hts_avls),
      per: parseKisNullableFloat(q.per),
      pbr: parseKisNullableFloat(q.pbr),
      eps: parseKisNullableFloat(q.eps),
      bps: parseKisNullableFloat(q.bps),
      foreignExhaustionPct: parseKisNullableNonNegativeFloat(q.hts_frgn_ehrt),
      foreignNetBuyQty: parseKisNullableSignedInt(q.frgn_ntby_qty),
      programNetBuyQty: parseKisNullableSignedInt(q.pgtr_ntby_qty),
      w52High: parseKisNullablePositiveFloat(q.w52_hgpr),
      w52Low: parseKisNullablePositiveFloat(q.w52_lwpr),
      volumeTurnoverPct: parseKisNullableNonNegativeFloat(q.vol_tnrt),
    };
  }
  /**
   * 종목 최근 수정 일봉을 조회한다 (15초 TTL 캐시 · 동시 요청 합류 · 최대 100종목 상한).
   */
  async bars(code: string, options?: { fresh?: boolean; signal?: AbortSignal }): Promise<KisBar[]> {
    if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    options?.signal?.throwIfAborted();
    const fresh = options?.fresh === true;
    const today = koreaDate();
    const cached = this.barsCache.get(code);
    if (!fresh && cached && cached.sessionDate === today && Date.now() - cached.observedAt < MARKET_REFRESH_MS) {
      this.barsCache.delete(code);
      this.barsCache.set(code, cached);
      return cached.rows.map(r => ({ ...r }));
    }
    const pending = this.barRequests.get(code);
    if (!fresh && pending) return (await within(pending, options?.signal)).map(r => ({ ...r }));
    const request = this.loadBars(code, fresh ? options?.signal : undefined);
    if (!fresh) this.barRequests.set(code, request);
    try {
      const rows = await within(request, options?.signal);
      if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      setBoundedCache(this.barsCache, code, { observedAt: Date.now(), sessionDate: koreaDate(), rows });
      return rows.map(r => ({ ...r }));
    } finally {
      if (!fresh) this.barRequests.delete(code);
    }
  }
  private async loadBars(code: string, signal?: AbortSignal): Promise<KisBar[]> {
    const start = new Date(); start.setUTCDate(start.getUTCDate() - 180);
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code, FID_INPUT_DATE_1: start.toISOString().slice(0, 10).replaceAll('-', ''), FID_INPUT_DATE_2: koreaDate(), FID_PERIOD_DIV_CODE: 'D', FID_ORG_ADJ_PRC: '0' }, false, '', undefined, signal, 'P3');
    const parsed = z.object({ output2: z.array(z.object({ stck_bsop_date: z.string(), stck_clpr: z.string() })) }).safeParse(data);
    if (!parsed.success) throw new Error('KIS 일봉 응답 계약이 일치하지 않습니다.');
    const rows = parsed.data.output2.filter(r => /^\d{8}$/.test(r.stck_bsop_date) && /^\d+(\.\d+)?$/.test(r.stck_clpr) && Number(r.stck_clpr) > 0).map(r => ({ date: r.stck_bsop_date, close: Number(r.stck_clpr) })).sort((a, b) => a.date.localeCompare(b.date));
    if (rows.length < 2 || new Set(rows.map(r => r.date)).size !== rows.length) throw new Error('KIS 일봉이 부족하거나 중복되었습니다.');
    return rows;
  }
  /**
   * 외부 네트워크 호출 없이 인메모리 캐시에 신선한(`maxAgeMs` 이내) 호가창 스냅샷이 있으면 복제본을 반환한다.
   */
  peekFreshOrderbook(code: string, maxAgeMs = 2_000): KisOrderbook | undefined {
    const parsed = codeSchema.safeParse(code);
    if (!parsed.success) return undefined;
    const cached = this.orderbooks.get(parsed.data);
    if (!cached) return undefined;
    const age = this.now() - Date.parse(cached.observedAt);
    if (!Number.isFinite(age) || age < -500 || age > maxAgeMs) return undefined;
    return structuredClone(cached);
  }
  /**
   * KIS 국내주식 10단계 호가·잔량 및 예상체결가를 읽기 전용으로 조회한다 (기본 3초 TTL · fresh=true 시 캐시·합류 우회).
   */
  async orderbook(code: string, fresh = false): Promise<KisOrderbook> {
    if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    const validCode = codeSchema.parse(code);
    if (!fresh) {
      const cached = this.orderbooks.get(validCode);
      if (cached && this.safeNowMs() - Date.parse(cached.observedAt) < ORDERBOOK_REFRESH_MS) {
        this.orderbooks.delete(validCode);
        this.orderbooks.set(validCode, cached);
        return structuredClone(cached);
      }
      const pending = this.orderbookRequests.get(validCode);
      if (pending) return structuredClone(await pending);
    }
    const request = this.loadOrderbook(validCode);
    if (!fresh) this.orderbookRequests.set(validCode, request);
    try {
      const snapshot = await request;
      if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      setBoundedCache(this.orderbooks, validCode, snapshot);
      return structuredClone(snapshot);
    } finally {
      if (!fresh) this.orderbookRequests.delete(validCode);
    }
  }
  private async loadOrderbook(code: string, signal?: AbortSignal): Promise<KisOrderbook> {
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn', 'FHKST01010200', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code }, false, '', undefined, signal, 'P2');
    const parsed = orderbookResponseSchema.safeParse(data);
    if (!parsed.success) throw new KisFailure('KIS 호가 응답 계약이 일치하지 않습니다.', 'contract');
    const out1 = parsed.data.output1 as Record<string, unknown> & z.infer<typeof orderbookOutput1Schema>;
    const asks: KisOrderbookLevel[] = [];
    const bids: KisOrderbookLevel[] = [];
    for (let level = 1; level <= 10; level++) {
      const askPrice = Number(out1[`askp${level}`] ?? 0);
      const askQty = Number(out1[`askp_rsqn${level}`] ?? 0);
      if (askPrice > 0) asks.push({ level, price: askPrice, qty: askQty });
      const bidPrice = Number(out1[`bidp${level}`] ?? 0);
      const bidQty = Number(out1[`bidp_rsqn${level}`] ?? 0);
      if (bidPrice > 0) bids.push({ level, price: bidPrice, qty: bidQty });
    }
    const totalAskQty = asks.length === 0 ? 0 : (out1.total_askp_rsqn ?? asks.reduce((sum, row) => sum + row.qty, 0));
    const totalBidQty = bids.length === 0 ? 0 : (out1.total_bidp_rsqn ?? bids.reduce((sum, row) => sum + row.qty, 0));
    const rawAntc = Array.isArray(parsed.data.output2) ? parsed.data.output2[0]?.antc_cnpr : parsed.data.output2?.antc_cnpr;
    const expectedPrice = rawAntc !== undefined && rawAntc > 0 ? rawAntc : undefined;
    const asprTime = out1.aspr_acpt_hour && out1.aspr_acpt_hour !== '' ? out1.aspr_acpt_hour : null;
    const snapshot: KisOrderbook = {
      code,
      asks,
      bids,
      totalAskQty,
      totalBidQty,
      asprTime,
      observedAt: new Date(this.now()).toISOString(),
      ...(expectedPrice !== undefined ? { expectedPrice } : {}),
    };
    try {
      this.orderbookObserver?.(snapshot);
    } catch {
      // 미시구조 OBI 훅 예외는 호가 조회·주문 프리플라이트로 전파하지 않는다.
    }
    return snapshot;
  }
  private resolveNotice(day: string, explicit?: ExchangeNotice): ExchangeNotice | undefined {
    return resolveEffectiveExchangeNotice(day, {
      explicit,
      policyNotice: this.exchangeNotice,
    });
  }
  /**
   * KIS 당일 체결 분봉을 읽기 전용으로 조회한다 (15초 TTL · 동시 요청 합류 · 최대 100종목 · 미래 시각 클램프).
   */
  async intraday(code: string, notice?: ExchangeNotice): Promise<KisIntraday> {
    if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    const validCode = codeSchema.parse(code);
    const sessionDate = koreaDate();
    const closeHour = krxHours(isoDay(sessionDate), this.resolveNotice(sessionDate, notice)).close.replace(':', '') + '00';
    const cached = this.intradayCache.get(validCode);
    if (
      cached &&
      cached.sessionDate === sessionDate &&
      this.intradayCloseHours.get(validCode) === closeHour &&
      Date.now() - Date.parse(cached.observedAt) < INTRADAY_REFRESH_MS
    ) {
      this.intradayCache.delete(validCode);
      this.intradayCache.set(validCode, cached);
      this.intradayCloseHours.delete(validCode);
      this.intradayCloseHours.set(validCode, closeHour);
      return structuredClone(cached);
    }
    const pending = this.intradayRequests.get(validCode);
    if (pending) return structuredClone(await pending);
    const request = this.loadIntraday(validCode, notice);
    this.intradayRequests.set(validCode, request);
    try {
      const snapshot = await request;
      if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      setBoundedCache(this.intradayCache, validCode, snapshot);
      setBoundedCache(this.intradayCloseHours, validCode, closeHour);
      return structuredClone(snapshot);
    } finally {
      this.intradayRequests.delete(validCode);
    }
  }
  private async loadIntraday(code: string, notice?: ExchangeNotice): Promise<KisIntraday> {
    const sessionDate = koreaDate();
    const session = krxHours(isoDay(sessionDate), this.resolveNotice(sessionDate, notice));
    const closeHour = session.close.replace(':', '') + '00';
    const currentHour = koreaTime();
    const clampedHour = currentHour < closeHour ? currentHour : closeHour;
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-time-itemchartprice', 'FHKST03010200', {
      FID_COND_MRKT_DIV_CODE: 'J',
      FID_INPUT_ISCD: code,
      FID_INPUT_HOUR_1: clampedHour,
      FID_PW_DATA_INCU_YN: 'N',
      FID_ETC_CLS_CODE: '',
    }, false, '', undefined, undefined, 'P2');
    const parsed = intradayResponseSchema.safeParse(data);
    if (!parsed.success) throw new KisFailure('KIS 당일 분봉 응답 계약이 일치하지 않습니다.', 'contract');
    const bars: KisIntradayBar[] = [];
    for (const row of parsed.data.output2) {
      if (
        row.stck_bsop_date === '' &&
        row.stck_cntg_hour === '' &&
        [row.stck_oprc, row.stck_hgpr, row.stck_lwpr, row.stck_prpr, row.cntg_vol].every(v => v === '' || v === '0')
      ) {
        continue;
      }
      if (!/^\d{8}$/.test(row.stck_bsop_date)) throw new KisFailure('KIS 당일 분봉 영업일 형식이 올바르지 않습니다.', 'contract');
      if (row.stck_bsop_date !== sessionDate) continue;
      if (!/^\d{6}$/.test(row.stck_cntg_hour)) throw new KisFailure('KIS 당일 분봉 시각 형식이 올바르지 않습니다.', 'contract');
      if (row.stck_cntg_hour > clampedHour) continue;
      const values = [row.stck_oprc, row.stck_hgpr, row.stck_lwpr, row.stck_prpr, row.cntg_vol];
      if (!values.every(v => /^\d+$/.test(v) && Number.isSafeInteger(Number(v)))) {
        throw new KisFailure('KIS 당일 분봉 가격·거래량 형식이 올바르지 않습니다.', 'contract');
      }
      const [open, high, low, close, volume] = values.map(Number);
      if (open <= 0 || high <= 0 || low <= 0 || close <= 0 || low > Math.min(open, close) || high < Math.max(open, close) || volume < 0) {
        throw new KisFailure('KIS 당일 분봉 시고저종 관계가 올바르지 않습니다.', 'contract');
      }
      bars.push({ date: sessionDate, time: row.stck_cntg_hour, open, high, low, close, volume });
    }
    bars.sort((a, b) => a.time.localeCompare(b.time));
    if (new Set(bars.map(b => b.time)).size !== bars.length) {
      throw new KisFailure('KIS 당일 분봉 시각이 중복되었습니다.', 'contract');
    }
    return {
      code,
      sessionDate,
      clampedHour,
      bars,
      observedAt: new Date().toISOString(),
    };
  }
  async dailyPage(input: DailyInput, from: string, to: string, signal?: AbortSignal): Promise<DailyPrice[]> {
    dailyInput.strip().parse(input); marketDate.parse(from); marketDate.parse(to);
    if (from < input.from || to > input.to || from > to) throw new Error('일봉 요청 기간이 올바르지 않습니다.');
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', {
      FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: input.code, FID_INPUT_DATE_1: from, FID_INPUT_DATE_2: to,
      FID_PERIOD_DIV_CODE: 'D', FID_ORG_ADJ_PRC: input.adjustment === 'adjusted' ? '0' : '1',
    }, false, '', undefined, signal, 'P3').catch(error => { throw new KisDataError('request', error instanceof Error ? error.message : 'KIS 일봉 요청에 실패했습니다.'); });
    const parsed = z.object({ rt_cd: z.literal('0'), output2: z.array(z.object({
      stck_bsop_date: z.string(), stck_oprc: z.string(), stck_hgpr: z.string(), stck_lwpr: z.string(), stck_clpr: z.string(), acml_vol: z.string(),
    })).max(100) }).safeParse(data);
    if (!parsed.success) throw new KisDataError('contract', 'KIS 일봉 응답 계약이 일치하지 않습니다.');
    return parsed.data.output2.filter(row => !Object.values(row).every(value => value === '')).map(row => {
      const date = marketDate.safeParse(row.stck_bsop_date);
      const values = [row.stck_oprc, row.stck_hgpr, row.stck_lwpr, row.stck_clpr, row.acml_vol];
      if (!date.success || date.data < from || date.data > to || !values.every(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) throw new KisDataError('contract', 'KIS 일봉 날짜·가격·거래량 또는 기간 경계가 올바르지 않습니다.');
      const [open, high, low, close, volume] = values.map(Number);
      const suspended = open === 0 && high === 0 && low === 0 && volume === 0;
      if (close <= 0 || (!suspended && (open <= 0 || low <= 0 || high <= 0 || low > Math.min(open, close) || high < Math.max(open, close) || low > high))) throw new KisDataError('contract', 'KIS 일봉 가격 또는 고가·저가 관계가 올바르지 않습니다.');
      return { date: date.data, open, high, low, close, volume };
    });
  }
  async etfWeights(code: string, signal?: AbortSignal) {
    const { data } = await this.request(
      '/uapi/etfetn/v1/quotations/inquire-component-stock-price',
      'FHKST121600C0',
      {
        FID_COND_MRKT_DIV_CODE: 'J',
        FID_INPUT_ISCD: code,
        FID_COND_SCR_DIV_CODE: '11216',
      },
      false,
      '',
      undefined,
      signal,
      'P3',
    );
    const result = z
      .object({
        rt_cd: z.literal('0'),
        output2: z
          .array(
            z.object({
              stck_shrn_iscd: z.string().regex(/^[0-9A-Z]{6}$/),
              etf_cnfg_issu_rlim: z.string().regex(/^\d+(?:\.\d+)?$/),
            }),
          )
          .min(1),
      })
      .parse(data);
    const weights = new Map<string, number>();
    for (const row of result.output2) {
      const weight = Number(row.etf_cnfg_issu_rlim) / 100;
      if (weight <= 0 || weight > 1 || weights.has(row.stck_shrn_iscd)) throw new Error('ETF 구성비 확인 필요');
      weights.set(row.stck_shrn_iscd, weight);
    }
    const total = [...weights.values()].reduce((v, w) => v + w, 0);
    if (total < 0.995 || total > 1.005) throw new Error('ETF 구성비 합계 확인 필요');
    return weights;
  }
  /**
   * KIS 국내주식 종목별 투자자 일별 매매동향(`FHKST01010900`, `/quotations/inquire-investor`)을
   * 수집 전용 `P3` 우선순위 레인 및 호스트 IPC 속도 제한 하에 읽기 전용으로 조회한다.
   * - KIS VTS 모의 서버에서 TR 제한·미지원·오류 또는 빈 응답이 반환되면 예외 대신
   *   `{ ok: false, fallbackRecommended: true, reason, msgCd? }`를 반환하여 KRX 공개 어댑터 자동 폴백을 지원한다.
   * - 호출자의 명시적 `AbortSignal` 취소, 클라이언트 종료(`KisNotSent`), 잘못된 종목코드 형식은 즉시 예외를 던진다.
   * @param code 6자리 KRX 종목코드 (`005930`, `00088K` 등)
   * @param options 선택 `AbortSignal` 및 시장 구분 코드(기본 `'J'`)
   */
  async getInvestorDailyFlows(
    code: string,
    options?: KisInvestorDailyFlowsOptions,
  ): Promise<KisInvestorDailyFlowsResult> {
    if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    options?.signal?.throwIfAborted();
    const validCode = masterCodeSchema.parse(code.trim());
    let data: unknown;
    try {
      const response = await this.request(
        INVESTOR_DAILY_FLOW_ENDPOINT,
        INVESTOR_DAILY_FLOW_TR_ID,
        {
          FID_COND_MRKT_DIV_CODE: options?.marketDivCode ?? 'J',
          FID_INPUT_ISCD: validCode,
        },
        false,
        '',
        undefined,
        options?.signal,
        'P3',
      );
      data = response.data;
    } catch (error) {
      if (options?.signal?.aborted || this.isShuttingDown()) {
        throw error;
      }
      const msgCd =
        error instanceof KisFailure && typeof error.code === 'string' && error.code.trim().length > 0
          ? error.code.trim()
          : undefined;
      const reason =
        error instanceof Error
          ? this.redactSensitive(error.message)
          : 'KIS 투자자별 매매동향 요청에 실패했습니다.';
      return {
        ok: false,
        fallbackRecommended: true,
        reason,
        ...(msgCd !== undefined ? { msgCd } : {}),
      };
    }

    if (!isPlainRecord(data)) {
      return {
        ok: false,
        fallbackRecommended: true,
        reason: 'KIS 투자자별 매매동향 응답이 JSON 객체가 아닙니다.',
      };
    }
    const rawMsgCd =
      typeof data.msg_cd === 'string' && /^[A-Za-z0-9_-]{1,30}$/.test(data.msg_cd.trim())
        ? data.msg_cd.trim()
        : undefined;
    if ('rt_cd' in data && data.rt_cd !== '0') {
      return {
        ok: false,
        fallbackRecommended: true,
        reason: 'KIS 투자자별 매매동향 응답이 성공 코드(rt_cd=0)가 아닙니다.',
        ...(rawMsgCd !== undefined ? { msgCd: rawMsgCd } : {}),
      };
    }
    const rawList = Array.isArray(data.output)
      ? data.output
      : Array.isArray(data.output2)
        ? data.output2
        : null;
    if (!rawList) {
      return {
        ok: false,
        fallbackRecommended: true,
        reason: 'KIS 투자자별 매매동향 응답(output) 배열 계약을 확인할 수 없습니다.',
        ...(rawMsgCd !== undefined ? { msgCd: rawMsgCd } : {}),
      };
    }

    const byDate = new Map<string, KisInvestorDailyFlowRow>();
    for (const item of rawList) {
      if (!isPlainRecord(item)) {
        return {
          ok: false,
          fallbackRecommended: true,
          reason: 'KIS 투자자별 매매동향 응답 행 형식이 올바르지 않습니다.',
          ...(rawMsgCd !== undefined ? { msgCd: rawMsgCd } : {}),
        };
      }
      const values = Object.values(item);
      if (values.length === 0 || values.every((v) => v === '' || v === null || v === undefined)) {
        continue;
      }
      const rawDate = typeof item.stck_bsop_date === 'string' ? item.stck_bsop_date.trim() : '';
      if (rawDate === '') continue;
      const parsedDate = marketDate.safeParse(rawDate);
      if (!parsedDate.success) {
        return {
          ok: false,
          fallbackRecommended: true,
          reason: 'KIS 투자자별 매매동향 영업일(stck_bsop_date) 형식이 올바르지 않습니다.',
          ...(rawMsgCd !== undefined ? { msgCd: rawMsgCd } : {}),
        };
      }
      const bsopDate = parsedDate.data;
      if (byDate.has(bsopDate)) continue;
      const isoDateStr = `${bsopDate.slice(0, 4)}-${bsopDate.slice(4, 6)}-${bsopDate.slice(6, 8)}`;
      byDate.set(bsopDate, {
        code: validCode,
        date: isoDateStr,
        bsopDate,
        close: parseKisNullablePositiveFloat(item.stck_clpr),
        foreignNetBuyQty: parseKisNullableSignedInt(item.frgn_ntby_qty),
        instNetBuyQty: parseKisNullableSignedInt(item.orgn_ntby_qty),
        retailNetBuyQty: parseKisNullableSignedInt(item.prsn_ntby_qty),
        foreignNetBuyAmount: parseKisNullableFloat(item.frgn_ntby_tr_pbmn),
        instNetBuyAmount: parseKisNullableFloat(item.orgn_ntby_tr_pbmn),
        retailNetBuyAmount: parseKisNullableFloat(item.prsn_ntby_tr_pbmn),
        programNetBuyQty: parseKisNullableSignedInt(item.pgtr_ntby_qty),
        programNetBuyAmount: parseKisNullableFloat(item.pgtr_ntby_tr_pbmn),
        pensionNetBuyQty: parseKisNullableSignedInt(item.pnsn_ntby_qty ?? item.ntmn_ntby_qty),
        pensionNetBuyAmount: parseKisNullableFloat(item.pnsn_ntby_tr_pbmn ?? item.ntmn_ntby_tr_pbmn),
      });
    }

    const rows = [...byDate.values()].sort((a, b) => a.bsopDate.localeCompare(b.bsopDate));
    if (rows.length === 0) {
      return {
        ok: false,
        fallbackRecommended: true,
        reason: 'KIS 투자자별 매매동향 유효 응답 행이 비어 있습니다(VTS 미지원 가능성).',
        ...(rawMsgCd !== undefined ? { msgCd: rawMsgCd } : {}),
      };
    }
    return {
      ok: true,
      rows,
      source: 'kis',
    };
  }
  /** `getInvestorDailyFlows`의 호환 별칭 (PR-0B2 수집 스크립트 연동용). */
  async fetchInvestorDailyFlows(
    code: string,
    options?: KisInvestorDailyFlowsOptions,
  ): Promise<KisInvestorDailyFlowsResult> {
    return this.getInvestorDailyFlows(code, options);
  }
  async buyingPower(code: string, price: number, signal?: AbortSignal) {
    const { data } = await this.request('/uapi/domestic-stock/v1/trading/inquire-psbl-order', 'VTTC8908R', { ...this.accountParams(), PDNO: code, ORD_UNPR: String(price), ORD_DVSN: '01', CMA_EVLU_AMT_ICLD_YN: 'N', OVRS_ICLD_YN: 'N' }, false, '', undefined, signal, 'P1');
    const parsed = z.object({ rt_cd: z.literal('0'), output: z.object({ nrcvb_buy_qty: amount.refine(Number.isSafeInteger), nrcvb_buy_amt: amount, ord_psbl_cash: amount }) }).safeParse(data);
    if (!parsed.success) throw new Error('KIS 미수 없는 주문 가능 수량을 확인하지 못했습니다.');
    return { qty: parsed.data.output.nrcvb_buy_qty, cash: Math.min(parsed.data.output.nrcvb_buy_amt, parsed.data.output.ord_psbl_cash) };
  }
  /**
   * KIS 모의투자 일별 주문·체결 내역(`VTTC0081R`)을 연속조회(`tr_cont` `'M'`/`'F'`, `ctx_area_fk100`/`ctx_area_nk100`) 끝까지 순회하여 반환한다.
   * - 정정·취소 원주문번호(`orgn_odno` → `originalBrokerId`, 빈 문자열·`0000000000` 제외) 및 평균체결가(`avg_prvs` → `avgFillPrice`)를 안전 파싱한다.
   * - 중간 페이지 오류, 커서 누락·반복, 비정상 `tr_cont`, 페이지 상한(`MAX_DAILY_ORDER_PAGES = 50`) 도달 시 즉시 예외를 던져 불완전 조회 결과가 원장에 반영되지 않게 차단한다.
   */
  async dailyOrders(
    date = koreaDate(),
    endDate = date,
    options?: { priority?: KisPriority; signal?: AbortSignal },
  ): Promise<BrokerOrder[]> {
    marketDate.parse(date);
    marketDate.parse(endDate);
    if (date > endDate) {
      throw new Error('KIS 주문 조회 시작일이 종료일보다 늦습니다.');
    }
    options?.signal?.throwIfAborted();
    const parseOptionalNonNegSafeInt = (
      raw: unknown,
    ): { provided: boolean; valid: boolean; value?: number } => {
      if (raw === undefined || raw === null) {
        return { provided: false, valid: true, value: undefined };
      }
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed === '') {
          return { provided: false, valid: true, value: undefined };
        }
        if (/^\d+$/.test(trimmed)) {
          const num = Number(trimmed);
          return Number.isSafeInteger(num) && num >= 0
            ? { provided: true, valid: true, value: num }
            : { provided: true, valid: false };
        }
        return { provided: true, valid: false };
      }
      if (typeof raw === 'number') {
        return Number.isSafeInteger(raw) && raw >= 0
          ? { provided: true, valid: true, value: raw }
          : { provided: true, valid: false };
      }
      return { provided: true, valid: false };
    };
    const parseRequiredSafeInt = (
      raw: unknown,
      min: number,
    ): { valid: boolean; value: number } => {
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (/^\d+$/.test(trimmed)) {
          const num = Number(trimmed);
          if (Number.isSafeInteger(num) && num >= min) {
            return { valid: true, value: num };
          }
        }
        return { valid: false, value: 0 };
      }
      if (typeof raw === 'number') {
        if (Number.isSafeInteger(raw) && raw >= min) {
          return { valid: true, value: raw };
        }
        return { valid: false, value: 0 };
      }
      return { valid: false, value: 0 };
    };
    const parseOptionalOriginalBrokerId = (
      raw: unknown,
    ): { valid: boolean; value?: string } => {
      if (raw === undefined || raw === null) {
        return { valid: true, value: undefined };
      }
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed === '' || /^0+$/.test(trimmed)) {
          return { valid: true, value: undefined };
        }
        if (/^\d{1,10}$/.test(trimmed) && Number(trimmed) > 0) {
          return { valid: true, value: trimmed.replace(/^0+(?=\d)/, '') };
        }
        return { valid: false, value: undefined };
      }
      return { valid: false, value: undefined };
    };
    const parseOptionalPositiveAvgPrice = (
      raw: unknown,
    ): { valid: boolean; value?: number } => {
      if (raw === undefined || raw === null) {
        return { valid: true, value: undefined };
      }
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed === '' || /^0+(?:\.0+)?$/.test(trimmed)) {
          return { valid: true, value: undefined };
        }
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed);
          return Number.isFinite(num) && num > 0
            ? { valid: true, value: num }
            : { valid: false, value: undefined };
        }
        return { valid: false, value: undefined };
      }
      if (typeof raw === 'number') {
        if (raw === 0) return { valid: true, value: undefined };
        return Number.isFinite(raw) && raw > 0
          ? { valid: true, value: raw }
          : { valid: false, value: undefined };
      }
      return { valid: false, value: undefined };
    };

    let fk = '', nk = ''; const seen = new Set<string>(); const rows: BrokerOrder[] = [];
    const effectivePriority: KisPriority = options?.priority ?? 'P1';
    for (let page = 0; page < MAX_DAILY_ORDER_PAGES; page++) {
      options?.signal?.throwIfAborted();
      const { response, data } = await this.request('/uapi/domestic-stock/v1/trading/inquire-daily-ccld', 'VTTC0081R', { ...this.accountParams(), INQR_STRT_DT: date, INQR_END_DT: endDate, SLL_BUY_DVSN_CD: '00', PDNO: '', CCLD_DVSN: '00', INQR_DVSN: '00', INQR_DVSN_3: '00', ORD_GNO_BRNO: '', ODNO: '', INQR_DVSN_1: '', CTX_AREA_FK100: fk, CTX_AREA_NK100: nk, EXCG_ID_DVSN_CD: 'KRX' }, false, page ? 'N' : '', undefined, options?.signal, effectivePriority);
      options?.signal?.throwIfAborted();
      const parsed = z
        .object({
          rt_cd: z.literal('0'),
          output1: z.array(
            z.object({
              odno: brokerId,
              orgn_odno: z.unknown().optional(),
              ord_dt: marketDate,
              ord_tmd: z.unknown().optional(),
              pdno: z.string().regex(/^\d{6}$/),
              prdt_name: z.string(),
              sll_buy_dvsn_cd: z.enum(['01', '02']),
              ord_qty: z.unknown(),
              ord_unpr: z.unknown(),
              ord_dvsn_cd: z.string().optional(),
              tot_ccld_qty: z.unknown(),
              tot_ccld_amt: z.unknown().optional(),
              avg_prvs: z.unknown().optional(),
              rmn_qty: z.unknown(),
              cncl_yn: z.enum(['Y', 'N']),
              cncl_cfrm_qty: z.unknown().optional(),
              rjct_qty: z.unknown().optional(),
              ord_gno_brno: organizationId,
            }),
          ),
          ctx_area_fk100: z.string().optional(),
          ctx_area_nk100: z.string().optional(),
        })
        .safeParse(data);
      if (!parsed.success) throw new KisFailure('KIS 주문 조회 응답 계약이 일치하지 않습니다.', 'contract');
      for (const o of parsed.data.output1) {
        if (
          rows.some(
            row =>
              row.date === o.ord_dt &&
              row.organization.replace(/^0+(?=\d)/, '') === o.ord_gno_brno.replace(/^0+(?=\d)/, '') &&
              row.brokerId.replace(/^0+(?=\d)/, '') === o.odno.replace(/^0+(?=\d)/, ''),
          )
        ) {
          throw new KisFailure('KIS 주문 조회에 중복 주문번호가 있습니다.', 'contract');
        }
        const ordQtyParsed = parseRequiredSafeInt(o.ord_qty, 1);
        const ordUnprParsed = parseRequiredSafeInt(o.ord_unpr, 0);
        const filledParsed = parseRequiredSafeInt(o.tot_ccld_qty, 0);
        const remParsed = parseRequiredSafeInt(o.rmn_qty, 0);
        const malformedRequiredField =
          !ordQtyParsed.valid || !ordUnprParsed.valid || !filledParsed.valid || !remParsed.valid;

        const safeOrdQty = ordQtyParsed.valid ? ordQtyParsed.value : 0;
        const safeOrdUnpr = ordUnprParsed.valid ? ordUnprParsed.value : 0;
        const safeFilled = filledParsed.valid ? filledParsed.value : 0;
        const safeRemaining = remParsed.valid ? remParsed.value : 0;

        const cancelParsed = parseOptionalNonNegSafeInt(o.cncl_cfrm_qty);
        const rejParsed = parseOptionalNonNegSafeInt(o.rjct_qty);
        const fillAmtParsed = parseOptionalNonNegSafeInt(o.tot_ccld_amt);
        const orgnParsed = parseOptionalOriginalBrokerId(o.orgn_odno);
        const avgPrvsParsed = parseOptionalPositiveAvgPrice(o.avg_prvs);

        const malformedExtraField =
          !cancelParsed.valid ||
          !rejParsed.valid ||
          !fillAmtParsed.valid ||
          !orgnParsed.valid ||
          !avgPrvsParsed.valid;
        const cancelQty = cancelParsed.valid ? cancelParsed.value : undefined;
        const rejQty = rejParsed.valid ? rejParsed.value : undefined;
        const rawFillAmt = fillAmtParsed.valid ? fillAmtParsed.value : undefined;
        const originalBrokerId = orgnParsed.valid ? orgnParsed.value : undefined;
        const avgFillPrice =
          !malformedRequiredField && avgPrvsParsed.valid && avgPrvsParsed.value !== undefined && safeFilled > 0
            ? avgPrvsParsed.value
            : undefined;

        const baseQtyOverflow = !malformedRequiredField && safeFilled + safeRemaining > safeOrdQty;
        const sumWithExtras = safeFilled + (cancelQty ?? 0) + (rejQty ?? 0) + safeRemaining;
        // remaining > 0인 미종결 주문은 (체결 + 잔량 + 확정취소 + 거부) 합계가 반드시 주문수량과 정확히 일치해야 함(수량 증발·초과 모두 모순)
        const openOrderMismatch = !malformedRequiredField && safeRemaining > 0 && sumWithExtras !== safeOrdQty;
        const settledPartialMismatch =
          !malformedRequiredField &&
          safeRemaining === 0 &&
          safeFilled < safeOrdQty &&
          ((o.cncl_yn === 'Y' && cancelParsed.provided && sumWithExtras !== safeOrdQty) ||
            (((cancelQty ?? 0) > 0 || (rejQty ?? 0) > 0) && sumWithExtras !== safeOrdQty));
        const zeroFillWithAmount =
          !malformedRequiredField && safeFilled === 0 && rawFillAmt !== undefined && rawFillAmt > 0;
        const fillAmountProvidedZero =
          !malformedRequiredField &&
          fillAmtParsed.provided &&
          fillAmtParsed.valid &&
          rawFillAmt === 0 &&
          safeFilled > 0;
        const quantityInconsistent =
          malformedRequiredField ||
          malformedExtraField ||
          baseQtyOverflow ||
          (!malformedRequiredField && sumWithExtras > safeOrdQty) ||
          openOrderMismatch ||
          settledPartialMismatch ||
          zeroFillWithAmount;
        const validFillAmount =
          !malformedRequiredField && rawFillAmt !== undefined && rawFillAmt > 0 && safeFilled > 0
            ? rawFillAmt
            : undefined;
        const validOrderTime =
          typeof o.ord_tmd === 'string' && /^(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(o.ord_tmd.trim())
            ? o.ord_tmd.trim()
            : undefined;
        rows.push({
          ...(originalBrokerId !== undefined ? { originalBrokerId } : {}),
          ...(avgFillPrice !== undefined ? { avgFillPrice } : {}),
          ...(fillAmountProvidedZero ? { fillAmountProvidedZero: true } : {}),
          ...(validFillAmount !== undefined ? { fillAmount: validFillAmount } : {}),
          ...(rejQty !== undefined ? { rejectedQty: rejQty } : {}),
          ...(quantityInconsistent ? { quantityInconsistent: true } : {}),
          ...(o.ord_dvsn_cd === '01' ? { orderType: 'market' as const } : {}),
          ...(validOrderTime !== undefined ? { orderTime: validOrderTime } : {}),
          brokerId: o.odno,
          date: o.ord_dt,
          code: o.pdno,
          name: o.prdt_name,
          side: o.sll_buy_dvsn_cd === '02' ? 'buy' : 'sell',
          qty: safeOrdQty,
          price: safeOrdUnpr,
          filled: safeFilled,
          remaining: safeRemaining,
          cancelled: quantityInconsistent ? false : o.cncl_yn === 'Y',
          confirmedCancelQty: cancelQty,
          organization: o.ord_gno_brno,
        });
      }
      const rawTrCont = (response.headers.get('tr_cont') ?? '').trim().toUpperCase();
      if (rawTrCont === '' || rawTrCont === 'D' || rawTrCont === 'E') return rows;
      if (rawTrCont !== 'M' && rawTrCont !== 'F') {
        throw new KisFailure('KIS 주문 연속조회 상태 헤더(tr_cont)를 확인할 수 없습니다.', 'contract');
      }
      fk = parsed.data.ctx_area_fk100?.trim() ?? ''; nk = parsed.data.ctx_area_nk100?.trim() ?? '';
      const cursor = `${fk}|${nk}`;
      if ((!fk && !nk) || seen.has(cursor)) throw new KisFailure('KIS 주문 연속조회 키가 누락되거나 반복되었습니다.', 'contract');
      seen.add(cursor);
    }
    throw new KisFailure('KIS 주문 전체 조회를 마치지 못했습니다.', 'contract');
  }
  async cancelAll(
    id: string,
    organization: string,
    beforeSend: () => void,
    options?: { signal?: AbortSignal; priority?: KisPriority; requestId?: string },
  ) {
    brokerId.parse(id); organizationId.parse(organization);
    const endpoint = '/uapi/domestic-stock/v1/trading/order-rvsecncl';
    const trId = 'VTTC0013U';
    const dispatchState: KisDispatchState = { transportStarted: false };
    let response: Response;
    let data: unknown;
    let elapsedMs = 0;
    try {
      ({ response, data, elapsedMs } = await this.request(endpoint, trId, {
        ...this.accountParams(), KRX_FWDG_ORD_ORGNO: organization, ORGN_ODNO: id,
        ORD_DVSN: '00', RVSE_CNCL_DVSN_CD: '02', ORD_QTY: '0', ORD_UNPR: '0', QTY_ALL_ORD_YN: 'Y', EXCG_ID_DVSN_CD: 'KRX',
      }, true, '', beforeSend, options?.signal, options?.priority ?? 'P0', dispatchState, options?.requestId));
    } catch (error) {
      throw this.normalizeMutationDispatchError(error, dispatchState, endpoint, options?.signal, trId);
    }
    const receipt = z.object({ rt_cd: z.literal('0'), output: z.object({ ODNO: brokerId, KRX_FWDG_ORD_ORGNO: organizationId }) }).safeParse(data);
    if (!receipt.success) {
      this.logKisError({
        trId,
        endpoint,
        httpStatus: response.status,
        kind: 'contract',
        reason: 'invalid_contract',
        elapsedMs,
        attempt: 1,
        requestId: options?.requestId,
        msgSummary: 'ContractError: 취소 응답 필수 필드(ODNO/KRX_FWDG_ORD_ORGNO) 계약 불일치',
      });
      throw new KisFailure('취소 응답을 확정할 수 없습니다. 재전송하지 마세요.', 'contract', {
        httpStatus: response.status,
        endpoint,
        trId,
      });
    }
  }
  async submit(
    input: Pick<PaperOrder, 'requestId' | 'code' | 'side' | 'qty' | 'price' | 'orderType'>,
    beforeSend?: BeforeSend,
    options?: { priority?: KisPriority; signal?: AbortSignal },
  ) {
    const endpoint = '/uapi/domestic-stock/v1/trading/order-cash';
    const trId = input.side === 'buy' ? 'VTTC0012U' : 'VTTC0011U';
    const dispatchState: KisDispatchState = { transportStarted: false };
    let response: Response;
    let data: unknown;
    let elapsedMs = 0;
    try {
      ({ response, data, elapsedMs } = await this.request(endpoint, trId, { ...this.accountParams(), PDNO: input.code, ORD_DVSN: 'orderType' in input && input.orderType === 'market' ? '01' : '00', ORD_QTY: String(input.qty), ORD_UNPR: String(input.price), EXCG_ID_DVSN_CD: 'KRX', SLL_TYPE: input.side === 'sell' ? '01' : '', CNDT_PRIC: '' }, true, '', beforeSend, options?.signal, options?.priority ?? 'P1', dispatchState, input.requestId));
    } catch (error) {
      throw this.normalizeMutationDispatchError(error, dispatchState, endpoint, options?.signal, trId);
    }
    const parsed = z.object({ rt_cd: z.literal('0'), output: z.object({ ODNO: brokerId, KRX_FWDG_ORD_ORGNO: organizationId }) }).safeParse(data);
    if (!parsed.success) {
      this.logKisError({
        trId,
        endpoint,
        httpStatus: response.status,
        kind: 'contract',
        reason: 'invalid_contract',
        elapsedMs,
        attempt: 1,
        requestId: input.requestId,
        msgSummary: 'ContractError: 주문 응답 필수 필드(ODNO/KRX_FWDG_ORD_ORGNO) 계약 불일치',
      });
      throw new KisFailure('주문 응답을 확정할 수 없습니다. 자동 재전송하지 않습니다.', 'contract', {
        httpStatus: response.status,
        endpoint,
        trId,
      });
    }
    return { brokerId: parsed.data.output.ODNO, organization: parsed.data.output.KRX_FWDG_ORD_ORGNO };
  }
  /**
   * 다음 WebSocket `approval_key` 재발급까지 남은 최소 대기 시간(ms)을 반환한다(비밀값 미노출).
   */
  approvalCooldownRemainingMs(nowMs = this.now()): number {
    if (!Number.isFinite(this.nextApprovalAt)) return 0;
    return Math.max(0, this.nextApprovalAt - nowMs);
  }
  /**
   * 직렬 전송 큐를 통해 KIS 모의 WebSocket `approval_key`를 메모리에만 발급·갱신한다.
   * - 최소 60초 재발급 쿨다운(`APPROVAL_COOLDOWN_MS`) 및 일일 최대 20회 상한(`APPROVAL_DAILY_LIMIT`)을 강제한다.
   * - 발급된 키는 `/api/state`, 로그, SQLite에 절대 저장·노출하지 않는다.
   */
  async issueApprovalKey(options?: { now?: () => number; signal?: AbortSignal }): Promise<string> {
    const readNow = options?.now ?? this.now;
    options?.signal?.throwIfAborted();
    if (!this.configured()) {
      throw new KisFailure(
        'KIS 모의 환경변수가 없거나 계좌 형식이 올바르지 않습니다. Infisical 주입을 확인하세요.',
        this.injection().phase === 'missing' ? 'missing' : 'invalid',
      );
    }
    if (!this.approvalInFlight) {
      const kstDay = new Date(readNow() + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
      if (this.approvalDailyCount.day !== kstDay) {
        this.approvalDailyCount = { day: kstDay, count: 0 };
      }
      if (readNow() < this.nextApprovalAt) {
        throw new KisFailure('WebSocket 접속키 재발급 최소 대기시간(60초) 이내입니다. 잠시 후 다시 시도하세요.', 'rate-limit');
      }
      if (this.approvalDailyCount.count >= APPROVAL_DAILY_LIMIT) {
        throw new KisFailure('당일 WebSocket 접속키 발급 상한(20회)에 도달했습니다.', 'rate-limit');
      }
      let pendingApproval!: Promise<string>;
      pendingApproval = (async () => {
        try {
          const { data } = await this.send(
            '/oauth2/Approval',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                grant_type: 'client_credentials',
                appkey: this.credentials.key,
                secretkey: this.credentials.secret,
              }),
            },
            () => {
              const currentNow = readNow();
              const currentDay = new Date(currentNow + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
              if (this.approvalDailyCount.day !== currentDay) {
                this.approvalDailyCount = { day: currentDay, count: 0 };
              }
              if (currentNow < this.nextApprovalAt) {
                throw new KisNotSent('WebSocket 접속키 재발급 최소 대기시간(60초) 이내입니다.', 'rate-limit');
              }
              if (this.approvalDailyCount.count >= APPROVAL_DAILY_LIMIT) {
                throw new KisNotSent('당일 WebSocket 접속키 발급 상한(20회)에 도달했습니다.', 'rate-limit');
              }
              this.nextApprovalAt = currentNow + APPROVAL_COOLDOWN_MS;
              this.approvalDailyCount.count += 1;
            },
            undefined,
            1,
            'P2',
          );
          const parsed = z
            .object({ approval_key: z.string().refine(validSecret) })
            .safeParse(data);
          if (!parsed.success) {
            throw new KisFailure('KIS 모의 WebSocket 접속키 응답 계약을 확인할 수 없습니다.', 'contract');
          }
          if (this.isShuttingDown()) {
            throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
          }
          const issuedAt = readNow();
          const issuedDay = new Date(issuedAt + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
          this.approvalKeyState = { value: parsed.data.approval_key, issuedAt, day: issuedDay };
          return parsed.data.approval_key;
        } finally {
          if (this.approvalInFlight === pendingApproval) {
            this.approvalInFlight = undefined;
          }
        }
      })();
      pendingApproval.catch(() => {});
      this.approvalInFlight = pendingApproval;
    }
    return within(this.approvalInFlight, this.effectiveSignal(options?.signal));
  }

  private invalidateExpiredToken(failedToken: string, error: KisAuthExpired): void {
    if (this.isShuttingDown()) return;
    if (this.token?.value === failedToken) {
      const { detail: _omitDetail, ...expiredFailure } = safeFailure(error);
      this.token = undefined;
      this.authError = error;
      this.accountState.authentication = {
        ...this.accountState.authentication,
        phase: 'expired',
        failure: expiredFailure,
      };
    }
  }

  private applySharedTokenHit(hit: KisValidSharedTokenHit, knownMono?: number): void {
    if (this.isShuttingDown()) return;
    const baseMono = knownMono ?? this.monotonicNow();
    const untilMono = baseMono + hit.remainingMs;
    const validUntilIso = new Date(hit.validUntilWallMs).toISOString();
    this.token = {
      value: hit.token,
      until: hit.validUntilWallMs,
      untilMono,
    };
    this.accountState.authentication = {
      phase: 'ready',
      lastSuccessAt: new Date(hit.issuedAtMs).toISOString(),
      validUntil: validUntilIso,
      failure: null,
      retryAt: null,
    };
    this.authError = undefined;
  }

  /**
   * 단조 시계를 **단 1회** 읽어 캐시 재사용(`cache`, 비용 0), 진행 중 공유 발급 합류(`joined`, 비용 1),
   * 신규 발급 개시(`issued`, 비용 1)를 원자적으로 확정하고 실제 HTTP 비용을 반환한다(R4-M1 + PR-1B IPC + R2).
   * - `onHttpCommitted`는 기한 만료·IPC 캐시 히트·취소 등으로 실제 `/oauth2/tokenP` transport가 0회일 때는 호출되지 않으며,
   *   실제 transport 개시가 확정된 시점에 정확히 통지된다.
   */
  async ensureToken(options?: {
    signal?: AbortSignal;
    remainingHttpBudget?: number;
    priority?: KisPriority;
    allowP0LocalFallback?: boolean;
    onHttpCommitted?: (cost: 1, source: 'issued' | 'joined') => void;
  }): Promise<KisTokenAcquisition> {
    if (this.isShuttingDown()) {
      throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    }
    const signal = options?.signal;
    signal?.throwIfAborted();
    if (!this.configured()) {
      throw new KisFailure(
        'KIS 모의 환경변수가 없거나 계좌 형식이 올바르지 않습니다. Infisical 주입을 확인하세요.',
        this.injection().phase === 'missing' ? 'missing' : 'invalid',
      );
    }
    const nowMono = this.monotonicNow();
    const cached = this.token;
    const isCachedValid = cached
      ? typeof cached.untilMono === 'number'
        ? cached.untilMono > nowMono
        : cached.until > Date.now()
      : false;
    if (cached && isCachedValid) {
      return { token: cached.value, source: 'cache', httpCost: 0 };
    }

    const isP0Caller = options?.priority === 'P0' || options?.allowP0LocalFallback === true;
    const ipc = options?.allowP0LocalFallback ? null : this.getIpc();
    if (!this.inFlightAuth && ipc) {
      const sharedFast = ipc.readSharedTokenCache(this.safeNowMs());
      if (sharedFast.status === 'hit') {
        this.applySharedTokenHit(sharedFast.hit, nowMono);
        return { token: sharedFast.hit.token, source: 'cache', httpCost: 0 };
      }
    }

    if (options?.remainingHttpBudget !== undefined && options.remainingHttpBudget <= 0) {
      throw new KisHttpBudgetExhaustedError();
    }

    let source: 'issued' | 'joined';
    let state = this.inFlightAuth;
    if (state) {
      source = 'joined';
      state.activeWaiters += 1;
      if (isP0Caller) {
        state.hasP0Waiter = true;
      }
    } else {
      if (nowMono < this.nextAuthAtMono) {
        throw this.authError ?? new KisFailure('KIS 인증 갱신 대기 중입니다. 1분 후 다시 확인하세요.', 'rate-limit');
      }
      source = 'issued';
      this.accountState.authentication = { ...this.accountState.authentication, phase: 'loading', failure: null };

      const newState: InFlightAuthState = {
        promise: undefined as unknown as Promise<{ token: string; transportStarted: boolean }>,
        transportStarted: false,
        activeWaiters: 1,
        hasP0Waiter: isP0Caller,
        waitersAbortController: new AbortController(),
        onTransportStartedListeners: new Set(),
      };
      state = newState;

      newState.promise = (async () => {
        let issueRight: Extract<KisTokenIssueRight, { kind: 'acquired' }> | null = null;
        let usedP0LocalFallback = options?.allowP0LocalFallback === true;
        let attemptWallMs = this.safeNowMs();
        try {
          if (ipc && !usedP0LocalFallback) {
            try {
              const reqBudgetMs = Math.max(20, Math.floor(this.requestSeconds * 1_000));
              const deadlineRemMs = Math.min(
                this.requestDeadline - this.monotonicNow(),
                this.requestWallDeadline - Date.now(),
              );
              const boundedReqWindowMs = Number.isFinite(deadlineRemMs)
                ? Math.max(20, Math.min(reqBudgetMs, Math.floor(deadlineRemMs)))
                : reqBudgetMs;
              const configuredLockWaitMs = this.ipcInitOptions?.tokenLockWaitMs;
              const effectiveLockWaitMs =
                typeof configuredLockWaitMs === 'number' && Number.isFinite(configuredLockWaitMs)
                  ? Number.isFinite(deadlineRemMs)
                    ? Math.max(20, Math.min(Math.floor(configuredLockWaitMs), boundedReqWindowMs))
                    : Math.max(20, Math.floor(configuredLockWaitMs))
                  : boundedReqWindowMs;

              const acquired = await ipc.acquireTokenIssueRight({
                signal: AbortSignal.any([
                  this.clientShutdownController.signal,
                  newState.waitersAbortController.signal,
                ]),
                maxWaitMs: effectiveLockWaitMs,
                maxIssueDurationMs: reqBudgetMs,
                shouldContinueWaiting: () => newState.activeWaiters > 0,
              });
              if (acquired.kind === 'cached') {
                this.applySharedTokenHit(acquired.hit);
                return { token: acquired.hit.token, transportStarted: false };
              }
              issueRight = acquired;
              newState.disposePreTransportResources = () => {
                issueRight?.dispose();
              };
              if (newState.activeWaiters <= 0) {
                issueRight.dispose();
                throw new KisNotSent('KIS 인증 대기 요청이 취소되었습니다.');
              }
            } catch (ipcErr) {
              if (this.isShuttingDown()) {
                throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
              }
              if (ipcErr instanceof KisIpcTokenCooldownError) {
                // R2-M3: 벽시계 급점프/역행에도 로컬 단조 인증 쿨다운이 60,000ms 상한을 절대 초과하지 않도록 이중 clamp
                const rawRemain = ipcErr.cooldownUntilMs - this.safeNowMs();
                const remainMs = Number.isFinite(rawRemain)
                  ? Math.min(KIS_IPC_TOKEN_COOLDOWN_MS, Math.max(0, Math.floor(rawRemain)))
                  : KIS_IPC_TOKEN_COOLDOWN_MS;
                const monoNow = this.monotonicNow();
                this.nextAuthAtMono = Math.min(
                  monoNow + KIS_IPC_TOKEN_COOLDOWN_MS,
                  Math.max(this.nextAuthAtMono, monoNow + remainMs),
                );
                throw new KisFailure(
                  'KIS 인증 갱신 대기 중입니다. 1분 후 다시 확인하세요. (EGW00133)',
                  'rate-limit',
                  { code: 'EGW00133', endpoint: '/oauth2/tokenP' },
                );
              }
              // R2-M2: 타 생존 프로세스가 정상 발급 중인 LOCK_HELD_ACTIVE 상태에서는 P0라도 절대 로컬 중복 tokenP를 발사하지 않는다!
              if (ipcErr instanceof KisIpcLockHeldTimeoutError) {
                throw new KisNotSent(ipcErr.message, 'rate-limit');
              }
              if (
                newState.waitersAbortController.signal.aborted ||
                (ipcErr instanceof KisIpcUnavailableError && ipcErr.reasonCode === 'waiters_cancelled')
              ) {
                throw new KisNotSent('KIS 인증 대기 요청이 취소되었습니다.');
              }
              if (ipcErr instanceof KisIpcSecurityError || ipcErr instanceof KisIpcUnavailableError) {
                if (newState.hasP0Waiter) {
                  usedP0LocalFallback = true;
                  this.logKisIpcWarning(
                    {
                      reason: ipcErr.reasonCode,
                      detail: ipcErr.message,
                      namespacePrefix: ipc.namespace.slice(0, 8),
                    },
                    { phase: 'token_lock', fallback: 'local_p0_auth' },
                  );
                } else {
                  throw new KisNotSent(
                    'KIS 프로세스 간 IPC 인증 상태를 확인할 수 없어 요청을 안전 차단했습니다.',
                    'rate-limit',
                  );
                }
              } else {
                throw ipcErr;
              }
            }
          }

          // 공유 인증 발급은 활성 대기자가 1명 이상 남아 있는 한 개별 호출자 취소와 격리하되(M1),
          // 실제 HTTP tokenP 발사 전(!transportStarted)에 모든 대기자가 취소(activeWaiters === 0)되면
          // AUTH 큐 예약과 하트비트를 즉시 취소·반납하여 불필요한 tokenP 발사를 0회로 차단한다(R3-m1).
          const { response, data } = await this.sendAuthToken(
            '/oauth2/tokenP',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                grant_type: 'client_credentials',
                appkey: this.credentials.key,
                appsecret: this.credentials.secret,
              }),
            },
            (checkRequestWindow) => {
              checkRequestWindow();
              attemptWallMs = this.safeNowMs();
              newState.transportStarted = true;
              newState.disposePreTransportResources = undefined;
              this.nextAuthAtMono = this.monotonicNow() + KIS_IPC_TOKEN_COOLDOWN_MS;
              for (const listener of [...newState.onTransportStartedListeners]) {
                try {
                  listener();
                } catch {
                  /* ignore observer callback error */
                }
              }
              newState.onTransportStartedListeners.clear();
            },
            newState.waitersAbortController.signal,
            newState.hasP0Waiter,
            usedP0LocalFallback,
          );
          if (this.isShuttingDown()) {
            throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
          }
          const parsed = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() }).safeParse(data);
          if (!parsed.success) {
            throw new KisFailure('KIS 모의 토큰 발급 응답 계약을 확인할 수 없습니다.', 'contract', {
              httpStatus: response.status,
              endpoint: '/oauth2/tokenP',
            });
          }
          const rawLifetimeMs = Math.max(0, parsed.data.expires_in - 60) * 1000;
          const rawValidUntil = new Date(Date.now() + rawLifetimeMs);
          if (!Number.isFinite(rawLifetimeMs) || !Number.isFinite(rawValidUntil.getTime())) {
            throw new KisFailure('KIS 모의 토큰 유효기간을 확인할 수 없습니다.', 'contract', {
              httpStatus: response.status,
              endpoint: '/oauth2/tokenP',
            });
          }
          const maxAfterSkewMs = Math.max(0, MAX_KIS_IPC_TOKEN_TTL_MS - KIS_IPC_TOKEN_EXPIRY_SKEW_MS);
          const lifetimeMs = Math.min(maxAfterSkewMs, rawLifetimeMs);
          const validUntil = new Date(Date.now() + lifetimeMs);
          const untilMono = this.monotonicNow() + lifetimeMs;
          this.token = { value: parsed.data.access_token, until: validUntil.getTime(), untilMono };
          this.accountState.authentication = {
            phase: 'ready',
            lastSuccessAt: new Date().toISOString(),
            validUntil: validUntil.toISOString(),
            failure: null,
            retryAt: null,
          };
          this.authError = undefined;
          if (issueRight && !this.isShuttingDown()) {
            await issueRight.completeSuccess(
              parsed.data.access_token,
              parsed.data.expires_in,
              attemptWallMs,
            );
          }
          return { token: this.token.value, transportStarted: true };
        } catch (error) {
          if (this.isShuttingDown()) {
            throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
          }
          if (issueRight) {
            const isRateLimited133 = error instanceof KisFailure && error.code === 'EGW00133';
            await issueRight.completeFailure({
              transportStarted: newState.transportStarted,
              isRateLimited133,
              attemptWallMs,
            });
          }
          if (this.isShuttingDown()) {
            throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
          }
          const { detail: _omitDetail, ...failure } = safeFailure(error);
          this.accountState.authentication = {
            ...this.accountState.authentication,
            phase: failure.kind === 'expired' ? 'expired' : 'error',
            failure,
          };
          if (!newState.transportStarted && error instanceof KisNotSent) {
            throw error;
          }
          this.authError = new KisFailure(failure.message, failure.kind, failure);
          throw this.authError;
        } finally {
          issueRight?.dispose();
          if (this.inFlightAuth === newState) {
            this.inFlightAuth = undefined;
          }
        }
      })();
      newState.promise.catch(() => {});
      this.inFlightAuth = newState;
    }

    let commitListener: (() => void) | undefined;
    if (options?.onHttpCommitted) {
      if (state.transportStarted) {
        options.onHttpCommitted(1, source);
      } else {
        commitListener = () => {
          options.onHttpCommitted?.(1, source);
        };
        state.onTransportStartedListeners.add(commitListener);
      }
    }

    try {
      const outcome = await within(state.promise, this.effectiveSignal(signal));
      if (this.isShuttingDown()) {
        throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      }
      if (!outcome.transportStarted) {
        return { token: outcome.token, source: 'cache', httpCost: 0 };
      }
      return { token: outcome.token, source, httpCost: 1 };
    } catch (err) {
      if (this.isShuttingDown()) {
        throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      }
      throw err;
    } finally {
      if (commitListener) {
        state.onTransportStartedListeners.delete(commitListener);
      }
      state.activeWaiters = Math.max(0, state.activeWaiters - 1);
      if (state.activeWaiters === 0 && !state.transportStarted) {
        state.disposePreTransportResources?.();
        if (!state.waitersAbortController.signal.aborted) {
          state.waitersAbortController.abort(
            new KisNotSent('KIS 인증 대기 요청이 취소되었습니다.'),
          );
        }
      }
    }
  }

  /**
   * 만료된 토큰을 CAS 무효화한 뒤 단일 시계 판정 `ensureToken`을 호출하여 갱신·합류·캐시 재사용 비용을 확정한다(R4-M1 + PR-1B CAS).
   */
  async refreshToken(
    failedToken: string,
    expiredError: KisAuthExpired,
    options?: {
      signal?: AbortSignal;
      remainingHttpBudget?: number;
      priority?: KisPriority;
      allowP0LocalFallback?: boolean;
      onHttpCommitted?: (cost: 1, source: 'issued' | 'joined') => void;
    },
  ): Promise<KisTokenAcquisition> {
    if (this.isShuttingDown()) {
      throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    }
    this.invalidateExpiredToken(failedToken, expiredError);
    const ipc =
      options?.allowP0LocalFallback || this.isShuttingDown()
        ? null
        : this.getIpc();
    if (ipc) {
      const cas = await ipc.invalidateSharedTokenIfMatch(
        failedToken,
        this.effectiveSignal(options?.signal),
      );
      if (this.isShuttingDown()) {
        throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      }
      if (cas.replacement) {
        this.applySharedTokenHit(cas.replacement);
        return { token: cas.replacement.token, source: 'cache', httpCost: 0 };
      }
    }
    return this.ensureToken(options);
  }

  private async accessToken(signal?: AbortSignal): Promise<string> {
    const acquired = await this.ensureToken({ signal });
    return acquired.token;
  }
  connection(): ConnectionState {
    if (this.closedConnectionSnapshot) {
      return structuredClone(this.closedConnectionSnapshot);
    }
    const status = freshness(this.accountState.status);
    let authentication = this.accountState.authentication;
    if (authentication.phase === 'ready') {
      if (this.token && typeof this.token.untilMono === 'number') {
        if (this.monotonicNow() >= this.token.untilMono) {
          authentication = {
            ...authentication,
            phase: 'expired',
            failure: {
              kind: 'expired',
              message: 'KIS 모의 토큰 재확인 시각이 지났습니다. 다시 조회하면 인증을 갱신합니다.',
            },
          };
        }
      } else {
        authentication = authenticationStatus(authentication);
      }
    }
    const remainingCooldownMs = Math.min(
      KIS_IPC_TOKEN_COOLDOWN_MS,
      this.nextAuthAtMono - this.monotonicNow(),
    );
    authentication = {
      ...authentication,
      retryAt:
        authentication.phase !== 'ready' && remainingCooldownMs > 0
          ? new Date(Date.now() + remainingCooldownMs).toISOString()
          : null,
    };
    return structuredClone({ ...this.accountState, balanceSeconds:this.balanceSeconds, configured: this.configured(), injection: this.injection(), authentication, status, connected: status.phase === 'ready' });
  }
  async balance(fresh = false, options?: { signal?: AbortSignal }): Promise<ConnectionState> {
    if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
    options?.signal?.throwIfAborted();
    if (!fresh && this.balanceRequest) {
      return options?.signal ? await within(this.balanceRequest, options.signal) : this.balanceRequest;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new KisFailure(`KIS 잔고 전체 조회 제한시간(${this.balanceSeconds}초)이 지났습니다. 상태를 확인한 뒤 수동 재조회하세요.`, 'network')), this.balanceSeconds * 1000);
    const onCallerAbort = () => {
      controller.abort(
        options?.signal?.reason instanceof Error
          ? options.signal.reason
          : new KisNotSent('호출자 취소로 잔고 조회를 중단했습니다.'),
      );
    };
    options?.signal?.addEventListener('abort', onCallerAbort, { once: true });
    try {
      if (fresh) while (this.balanceRequest) await within(this.balanceRequest.catch(() => {}), this.effectiveSignal(controller.signal));
      controller.signal.throwIfAborted();
      if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      const snapshotBeforeLoad = structuredClone(this.accountState);
      this.accountState.checkStartedAt = new Date().toISOString();
      this.accountState.status = { ...this.accountState.status, phase: 'loading', complete: false, error: null, pages: 0 };
      this.accountState.failure = null;
      const request = this.loadBalance(controller.signal).catch(error => {
        if (this.isShuttingDown()) {
          throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
        }
        if (options?.signal?.aborted) {
          this.accountState = snapshotBeforeLoad;
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new KisNotSent('호출자 취소로 잔고 조회를 중단했습니다.');
        }
        const failure = safeFailure(error); const message = failure.message;
        const previous = this.accountState.status;
        this.accountState = { ...this.accountState, connected: false, message, failure, status: { ...previous, phase: previous.pages > 0 ? 'partial' : this.configured() ? 'error' : 'disconnected', complete: false, observedAt: new Date().toISOString(), error: message } };
        throw error instanceof KisFailure ? error : new KisFailure(message, failure.kind, failure);
      }).finally(() => {
        if (this.balanceRequest === request) this.balanceRequest = undefined;
      });
      this.balanceRequest = request;
      return await request;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onCallerAbort);
    }
  }
  private async loadBalance(signal: AbortSignal): Promise<ConnectionState> {
    const positions: NonNullable<ConnectionState['balance']>['positions'] = [];
    let fk = '', nk = '', cash = 0, totalEquity = 0; const seen = new Set<string>();
    let settlementCash: number | undefined; let nextDayCash: number | undefined;
    for (let page = 0; page < 50; page++) {
      const params = { ...this.accountParams(), AFHR_FLPR_YN: 'N', OFL_YN: '', INQR_DVSN: '02', UNPR_DVSN: '01', FUND_STTL_ICLD_YN: 'N', FNCG_AMT_AUTO_RDPT_YN: 'N', PRCS_DVSN: '00', CTX_AREA_FK100: fk, CTX_AREA_NK100: nk };
      const { response, data } = await this.request('/uapi/domestic-stock/v1/trading/inquire-balance', 'VTTC8434R', params, false, page ? 'N' : '', undefined, signal, 'P2');
      if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
      signal.throwIfAborted();
      const parsed = balanceSchema.safeParse(data);
      if (!parsed.success) throw new KisFailure('KIS 모의 잔고 응답 계약이 일치하지 않습니다. 불완전 잔고는 표시하지 않습니다.', 'contract');
      this.accountState.status = { ...this.accountState.status, observedAt: new Date().toISOString(), pages: page + 1 };
      if (page > 0 && (cash !== parsed.data.output2[0].dnca_tot_amt || totalEquity !== parsed.data.output2[0].tot_evlu_amt || settlementCash !== parsed.data.output2[0].prvs_rcdl_excc_amt || nextDayCash !== parsed.data.output2[0].nxdy_excc_amt)) throw new KisFailure('KIS 잔고 페이지 사이에 계좌 합계가 바뀌었습니다. 다시 조회하세요.', 'contract');
      cash = parsed.data.output2[0].dnca_tot_amt;
      totalEquity = parsed.data.output2[0].tot_evlu_amt;
      settlementCash = parsed.data.output2[0].prvs_rcdl_excc_amt;
      nextDayCash = parsed.data.output2[0].nxdy_excc_amt;
      positions.push(...parsed.data.output1.filter(p => p.hldg_qty > 0).map(p => ({ code: p.pdno, name: p.prdt_name, qty: p.hldg_qty, ...(p.ord_psbl_qty !== undefined ? { sellable: p.ord_psbl_qty } : {}), average: p.pchs_avg_pric, price: p.prpr })));
      if (new Set(positions.map(p => p.code)).size !== positions.length) throw new KisFailure('KIS 잔고 페이지에 중복 종목이 있어 전체 잔고를 확정할 수 없습니다.', 'contract');
      if (!['M', 'F'].includes(response.headers.get('tr_cont') ?? '')) {
        if (this.isShuttingDown()) throw new KisNotSent('KIS 클라이언트가 종료되었습니다.');
        const now = new Date().toISOString();
        this.accountState = { ...this.accountState, configured: true, mode: 'paper', connected: true, checkedAt: now, failure: null, message: 'KIS 모의 인증과 전체 잔고 조회 응답을 확인했습니다. 주문 검증은 별도입니다.', balance: { cash, totalEquity, positions, ...(settlementCash !== undefined ? { settlementCash } : {}), ...(nextDayCash !== undefined ? { nextDayCash } : {}) }, status: { ...this.accountState.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, error: null } };
        return this.connection();
      }
      fk = parsed.data.ctx_area_fk100?.trim() ?? ''; nk = parsed.data.ctx_area_nk100?.trim() ?? '';
      const cursor = `${fk}|${nk}`;
      if ((!fk && !nk) || seen.has(cursor)) throw new KisFailure('KIS 잔고 연속조회 키가 누락되거나 반복되었습니다.', 'contract');
      seen.add(cursor);
    }
    throw new KisFailure('KIS 잔고 전체 페이지 조회를 마치지 못했습니다.', 'contract');
  }
}

/**
 * `KisClient.getInvestorDailyFlows`를 호출하는 함수형 헬퍼 (후속 PR-0B2 수집기 연동용).
 * @param client 초기화된 `KisClient` 인스턴스
 * @param code 6자리 KRX 종목코드
 * @param options 선택 `AbortSignal` 및 시장 구분 코드
 */
export async function fetchInvestorDailyFlows(
  client: Pick<KisClient, 'getInvestorDailyFlows'>,
  code: string,
  options?: KisInvestorDailyFlowsOptions,
): Promise<KisInvestorDailyFlowsResult> {
  return client.getInvestorDailyFlows(code, options);
}
