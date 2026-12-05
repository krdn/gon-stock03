import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ConnectionState, ConnectionFailure, KisQuote, KisBar, KisOrderbook, KisOrderbookLevel, KisIntraday, KisIntradayBar, BrokerOrder, PaperOrder } from '../shared/model.ts';
import { authenticationStatus, disconnectedConnection, freshness, QUOTE_REFRESH_MS } from '../shared/status.ts';
import { dailyInput, INTRADAY_REFRESH_MS, MARKET_REFRESH_MS, marketDate, ORDERBOOK_REFRESH_MS, type DailyInput, type DailyPrice } from '../shared/market-data.ts';
import { codeSchema } from '../shared/contracts.ts';
import { isoDay, resolveSessionNotice } from '../shared/krx-calendar.ts';
import { exchangeNotice, krxHours, type ExchangeNotice } from '../shared/trading-policy.ts';
import { redactSensitive as redactSharedSensitive } from './redact.ts';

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
const brokerId = z.string().regex(/^\d{1,10}$/).refine(value => Number(value) > 0);
const organizationId = z.string().regex(/^\d{1,5}$/).refine(value => Number(value) > 0);
const balanceSchema = z.object({
  rt_cd: z.literal('0'),
  output1: z.array(z.object({ pdno: z.string(), prdt_name: z.string(), hldg_qty: amount, ord_psbl_qty: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()).optional().catch(undefined), pchs_avg_pric: amount, prpr: z.union([amount, z.literal(''), z.null()]).optional().transform(value => typeof value === 'number' && value > 0 ? value : null) })),
  output2: z.array(z.object({ dnca_tot_amt: amount, tot_evlu_amt: amount })).min(1),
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
/** EGW00201 수신 시 직렬 큐 다음 요청에 적용하는 동적 추가 쿨다운 기본값·상한(ms). */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 2200;
export const MAX_RATE_LIMIT_COOLDOWN_MS = 2500;
/** 단일 GET 요청이 인증 갱신(최대 1회)과 일시 오류 재시도(최대 1회)를 조합해도 넘지 못하는 총 시도 상한. */
export const MAX_TOTAL_READ_ATTEMPTS = 3;

const AUTH_DENIED_CODES = new Set(['EGW00103', 'EGW00105', 'EGW00121', 'EGW00122']);
const MAX_SUMMARY_LENGTH = 160;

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
  /** EGW00201 수신 시 다음 직렬 큐 요청에 추가할 동적 쿨다운(ms, 최대 2500ms). */
  rateLimitCooldownMs?: number;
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
}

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
function isRetryableReadFailure(error: unknown): boolean {
  if (!(error instanceof KisFailure) || error instanceof KisAuthExpired || error instanceof KisNotSent) {
    return false;
  }
  // 응답 헤더 수신 후 본문 읽기 타임아웃·중단(network + httpStatus 5xx) 포함 모든 네트워크 오류는 재시도 금지
  if (error.kind === 'network') return false;
  if (error.code && AUTH_DENIED_CODES.has(error.code)) return false;
  if (error.code === 'EGW00201') {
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
  private token?: { value: string; until: number };
  private auth?: Promise<string>;
  private queue: Promise<unknown> = Promise.resolve();
  private lastCall = -Infinity;
  private pending = 0;
  private nextAuthAt = 0;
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
  private readonly retryBackoffMinMs: number;
  private readonly retryBackoffMaxMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly random: () => number;
  private readonly monotonicNow: () => number;
  private consecutiveCircuitFailures = 0;
  private circuitOpenUntilMs = -Infinity;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitBreakerCooldownMs: number;
  private circuitBreakerObserver?: KisClientOptions['onCircuitBreakerTrip'];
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
  }
  /** 서킷브레이커 발동 감시 콜백을 등록한다. */
  setCircuitBreakerObserver(observer: KisClientOptions['onCircuitBreakerTrip']): void {
    this.circuitBreakerObserver = observer;
  }
  /** 현재 KIS 서킷브레이커가 오픈(활성) 상태인지 반환한다. */
  isCircuitBreakerActive(): boolean {
    return this.now() < this.circuitOpenUntilMs;
  }
  /** 서킷브레이커를 수동/테스트 목적으로 즉시 오픈 상태로 전환한다. */
  tripCircuitBreaker(reason = 'KIS 서킷브레이커 발동', cooldownMs = this.circuitBreakerCooldownMs): void {
    const nowMs = this.now();
    const wasOpen = nowMs < this.circuitOpenUntilMs;
    this.consecutiveCircuitFailures = Math.max(this.consecutiveCircuitFailures, this.circuitBreakerThreshold);
    this.circuitOpenUntilMs = nowMs + Math.max(1, Math.floor(cooldownMs));
    if (!wasOpen && this.circuitBreakerObserver) {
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
    this.consecutiveCircuitFailures = 0;
    this.circuitOpenUntilMs = -Infinity;
  }
  private recordCircuitFailure(info: {
    kind: ConnectionFailure['kind'];
    endpoint: string;
    httpStatus?: number;
    message: string;
  }): void {
    if (info.kind !== 'upstream' && info.kind !== 'network' && info.kind !== 'permission') {
      return;
    }
    this.consecutiveCircuitFailures += 1;
    if (this.consecutiveCircuitFailures < this.circuitBreakerThreshold) {
      return;
    }
    const nowMs = this.now();
    const wasOpen = nowMs < this.circuitOpenUntilMs;
    this.circuitOpenUntilMs = nowMs + Math.max(1, this.circuitBreakerCooldownMs);
    if (!wasOpen && this.circuitBreakerObserver) {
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
  /** 현재 EGW00201 동적 쿨다운 값(ms)을 반환한다(관측·테스트 검증용). */
  currentDynamicCooldownMs(): number {
    return this.dynamicCooldownMs;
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
  static fromEnvironment() {
    return new KisClient({ key: process.env.KIS_APP_KEY ?? '', secret: process.env.KIS_APP_SECRET ?? '', account: process.env.KIS_CANO ?? '', product: process.env.KIS_ACNT_PRDT_CD ?? '' });
  }
  accountFingerprint() {
    if (!this.configured()) throw new Error('전략 계약의 모의 계좌 설정을 확인하세요.');
    return createHash('sha256').update(this.credentials.account + ':' + this.credentials.product).digest('hex');
  }
  configured() { const c = this.credentials; return Boolean(validSecret(c.key) && validSecret(c.secret) && /^\d{8}$/.test(c.account) && /^\d{2}$/.test(c.product)); }
  /**
   * 문자열에서 앱 키·시크릿·계좌번호(CANO/ACNT_PRDT_CD)·Bearer 토큰·승인키·HTS ID·쿼리스트링 및 추가 민감 문자열을 마스킹한다.
   */
  redactSensitive(text: string, extraSecrets: readonly (string | undefined | null)[] = []): string {
    const combinedAccount = this.credentials.account && this.credentials.product
      ? [
          `${this.credentials.account}-${this.credentials.product}`,
          `${this.credentials.account}${this.credentials.product}`,
        ]
      : [];
    return redactSharedSensitive(text, [
      ...combinedAccount,
      this.credentials.key,
      this.credentials.secret,
      this.credentials.account,
      this.token?.value,
      this.approvalKeyState?.value,
      process.env.KIS_HTS_ID,
      process.env.KIS_WS_APPROVAL_KEY,
      ...extraSecrets,
    ]);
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
    const stripped = candidate
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!stripped) return undefined;
    const redacted = this.redactSensitive(stripped).replace(/\s+/g, ' ').trim();
    if (!redacted) return undefined;
    return redacted.length > MAX_SUMMARY_LENGTH ? `${redacted.slice(0, MAX_SUMMARY_LENGTH - 1)}…` : redacted;
  }
  /** 민감정보가 완전히 마스킹된 단일행 JSON 구조화 오류 로그를 출력한다. */
  private logKisError(entry: {
    trId?: string;
    endpoint: string;
    httpStatus: number;
    msgCode?: string;
    kind: ConnectionFailure['kind'];
    attempt: number;
    msgSummary?: string;
  }) {
    const payload = {
      event: 'kis_api_error',
      timestamp: new Date(this.now()).toISOString(),
      trId: entry.trId ?? null,
      endpoint: entry.endpoint,
      httpStatus: entry.httpStatus,
      msgCode: entry.msgCode ?? null,
      kind: entry.kind,
      attempt: entry.attempt,
      msgSummary: entry.msgSummary ? this.redactSensitive(entry.msgSummary) : null,
    };
    const line = this.redactSensitive(JSON.stringify(payload));
    if (entry.httpStatus >= 500 || entry.kind === 'upstream' || entry.kind === 'network') {
      console.error(line);
    } else {
      console.warn(line);
    }
  }
  /** EGW00201 수신 시 다음 직렬 큐 요청에 일시적 추가 쿨다운을 설정한다. */
  private applyRateLimitCooldown() {
    if (this.rateLimitCooldownMs > 0) {
      this.dynamicCooldownMs = Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, this.rateLimitCooldownMs);
    }
  }
  /** 화이트리스트 GET 재시도에 사용할 지터 백오프 시간(ms)을 계산한다. */
  private computeRetryBackoffMs(): number {
    if (this.retryBackoffMaxMs <= 0) return 0;
    const span = this.retryBackoffMaxMs - this.retryBackoffMinMs;
    if (span <= 0) return this.retryBackoffMinMs;
    const sample = Math.min(1, Math.max(0, this.random()));
    return this.retryBackoffMinMs + Math.floor(sample * (span + 1));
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
    return Math.max(0, this.spacing + this.extraSpacingMs + this.dynamicCooldownMs - (this.monotonicNow() - this.lastCall));
  }
  private async send(path: string, init: RequestInit, beforeSend?: BeforeSend, signal?: AbortSignal, attempt = 1) {
    signal?.throwIfAborted();
    if (this.pending >= 30) throw new KisNotSent('KIS 요청 대기가 많습니다. 잠시 후 다시 확인하세요.', 'rate-limit');
    this.pending++;
    const job = this.queue.catch(() => {}).then(async () => {
      for (let wait = this.minimumRequestWaitMs(); wait > 0; wait = this.minimumRequestWaitMs()) await sleepWithSignal(wait, signal);
      signal?.throwIfAborted();
      let requestSignal: AbortSignal | undefined;
      const checkRequestWindow = () => {
        signal?.throwIfAborted();
        const remaining = Math.min(this.requestDeadline - this.monotonicNow(), this.requestWallDeadline - Date.now());
        if (remaining <= 0) throw new KisNotSent('승인된 조회 시간이 종료되었습니다. 자동 재조회하지 마세요.');
        const timeout = AbortSignal.timeout(Math.max(1, Math.floor(Math.min(this.requestSeconds * 1000, remaining))));
        requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      };
      // A strategy checks the transport deadline under the same SQLite lock as its dispatch marker.
      beforeSend?.(checkRequestWindow);
      if (!requestSignal) checkRequestWindow();
      const targetUrl = this.baseOrigin + path;
      const parsedTarget = new URL(targetUrl);
      if (!path.startsWith('/') || path.startsWith('//') || parsedTarget.origin !== this.baseOrigin) {
        throw new Error('비허용 KIS 요청 경로입니다.');
      }
      assertPaperKisRestEndpoint(targetUrl);
      const endpoint = parsedTarget.pathname;
      const rawTrId = new Headers(init.headers).get('tr_id') ?? undefined;
      const requestTrId = rawTrId && /^(?:VTTC|FHKST)[A-Z0-9]+$/.test(rawTrId) ? rawTrId : undefined;
      const options: RequestInit = { ...init, redirect: 'error', signal: requestSignal };
      let response: Response;
      try {
        let pendingResponse: Promise<Response>;
        try { pendingResponse = this.transport(targetUrl, options); }
        finally { this.lastCall = this.monotonicNow(); }
        response = await within(pendingResponse, signal);
      }
      catch {
        const msg = 'KIS 모의 서버 통신 실패 또는 시간 초과입니다. 실전 서버로 대체하지 않습니다.';
        this.recordCircuitFailure({ kind: 'network', endpoint, message: msg });
        throw new KisFailure(msg, 'network', {
          endpoint,
          ...(requestTrId ? { trId: requestTrId } : {}),
        });
      }
      if (response.status === 401 && init.method !== 'POST' && !response.headers.get('content-type')?.includes('json')) {
        this.logKisError({
          trId: requestTrId,
          endpoint,
          httpStatus: response.status,
          kind: 'expired',
          attempt,
        });
        throw new KisAuthExpired('KIS 모의 인증이 만료되거나 거부되었습니다.', {
          httpStatus: response.status,
          endpoint,
          ...(requestTrId ? { trId: requestTrId } : {}),
        });
      }
      let rawText = '';
      try { rawText = await within(response.text(), signal); }
      catch {
        const msg = 'KIS 모의 응답 수신 실패 또는 시간 초과입니다.';
        this.recordCircuitFailure({ kind: 'network', endpoint, httpStatus: response.status, message: msg });
        throw new KisFailure(msg, 'network', {
          httpStatus: response.status,
          endpoint,
          ...(requestTrId ? { trId: requestTrId } : {}),
        });
      }
      let data: unknown;
      if (rawText.trim().length > 0) {
        try { data = JSON.parse(rawText); }
        catch {
          if (response.ok) {
            const summary = this.summarizeUpstreamBody(undefined, rawText);
            this.logKisError({
              trId: requestTrId,
              endpoint,
              httpStatus: response.status,
              kind: 'contract',
              attempt,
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
        throw new KisFailure('KIS 응답 형식이 JSON이 아닙니다.', 'contract', {
          httpStatus: response.status,
          endpoint,
          ...(requestTrId ? { trId: requestTrId } : {}),
        });
      }
      const body = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
      const code = 'msg_cd' in body ? body.msg_cd : 'error_code' in body ? body.error_code : undefined;
      const safeMsgCode = this.extractSafeCode(code);
      const msgSummary = this.summarizeUpstreamBody(body, rawText);
      const rateLimited = code === 'EGW00201' || code === 'EGW00133' || response.status === 429;
      const authKeyDenied = ['EGW00103', 'EGW00105'].includes(typeof code === 'string' ? code : '');
      const denied = ['EGW00103', 'EGW00105', 'EGW00121', 'EGW00122'].includes(typeof code === 'string' ? code : '') || response.status === 401 || response.status === 403;
      if (code === 'EGW00201') {
        this.applyRateLimitCooldown();
      }
      const isAuthEndpoint = endpoint === '/oauth2/tokenP' || endpoint === '/oauth2/Approval';
      const meta: KisFailureMeta = {
        httpStatus: response.status,
        ...(safeMsgCode ? { code: safeMsgCode } : {}),
        ...(requestTrId ? { trId: requestTrId } : {}),
        endpoint,
        ...(!isAuthEndpoint && msgSummary ? { detail: msgSummary } : {}),
      };
      if (code === 'EGW00123' && init.method !== 'POST') {
        this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind: 'expired', attempt, msgSummary });
        throw new KisAuthExpired('KIS 모의 인증이 만료되었습니다 (EGW00123).', meta);
      }
      if (response.status === 401 && init.method !== 'POST' && !rateLimited && !authKeyDenied) {
        this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind: 'expired', attempt, msgSummary });
        throw new KisAuthExpired('KIS 모의 인증이 만료되거나 거부되었습니다.', meta);
      }
      if (!response.ok) {
        const kind: ConnectionFailure['kind'] = rateLimited ? 'rate-limit' : denied ? 'permission' : 'upstream';
        const codeTag = safeMsgCode ? ` (${safeMsgCode})` : '';
        const guidance = rateLimited
          ? '호출 제한 후 잠시 기다려 다시 확인하세요.'
          : denied
            ? '모의 키·서비스 권한을 확인하세요.'
            : '서비스 상태를 확인하고 다시 조회하세요.';
        this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind, attempt, msgSummary });
        const errMessage = `KIS 모의 API가 HTTP ${response.status}로 거부했습니다${codeTag}. ${guidance}`;
        this.recordCircuitFailure({ kind, endpoint, httpStatus: response.status, message: errMessage });
        throw new KisFailure(errMessage, kind, meta);
      }
      if (('rt_cd' in body && body.rt_cd !== '0') || ((init.method !== 'POST' || endpoint === '/oauth2/tokenP' || endpoint === '/oauth2/Approval') && 'error_code' in body)) {
        if (code === 'EGW00123') {
          this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind: 'expired', attempt, msgSummary });
          throw new KisAuthExpired('KIS 모의 인증이 만료되었습니다 (EGW00123).', meta);
        }
        const safeCode = safeMsgCode ?? 'UNKNOWN';
        const kind: ConnectionFailure['kind'] = rateLimited ? 'rate-limit' : denied ? 'permission' : 'rejected';
        const codeTag = safeMsgCode ? ` (${safeMsgCode})` : '';
        this.logKisError({ trId: requestTrId, endpoint, httpStatus: response.status, msgCode: safeMsgCode, kind, attempt, msgSummary });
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
      this.dynamicCooldownMs = 0;
      this.consecutiveCircuitFailures = 0;
      this.circuitOpenUntilMs = -Infinity;
      return { response, data };
    });
    this.queue = job;
    try { return await within(job, signal); } finally { this.pending--; }
  }
  private async request(path: string, tr: string, params: Record<string, string>, post = false, continuation = '', beforeSend?: BeforeSend, signal?: AbortSignal) {
    const safeTr = assertPaperKisTrId(tr);
    let token: string;
    try { token = await within(this.accessToken(signal), signal); }
    catch (error) { if (post) throw new KisNotSent('인증을 완료하지 못해 주문을 보내지 않았습니다.'); throw error; }
    const method = post ? 'POST' : 'GET';
    const canRetryTransient = !post && isRetryableIdempotentGet(method, path, safeTr);
    const maxTotalAttempts = post ? 1 : MAX_TOTAL_READ_ATTEMPTS;
    let authRetries = 0;
    let transientRetries = 0;
    let attempt = 0;

    const send = (value: string, currentAttempt: number) => this.send(path + (post ? '' : '?' + new URLSearchParams(params)), {
      method,
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${value}`, appkey: this.credentials.key, appsecret: this.credentials.secret, tr_id: safeTr, tr_cont: continuation, custtype: 'P' },
      ...(post ? { body: JSON.stringify(params) } : {}),
    }, beforeSend, signal, currentAttempt);

    while (attempt < maxTotalAttempts) {
      attempt += 1;
      try {
        return await send(token, attempt);
      } catch (error) {
        // POST 요청은 HTTP 500/502/503, EGW00201, 타임아웃, 인증 오류 등 어떤 경우에도 절대 재시도하지 않는다.
        if (post) throw error;

        if (error instanceof KisAuthExpired) {
          if (this.token?.value === token) {
            this.token = undefined; this.authError = error;
            this.accountState.authentication = { ...this.accountState.authentication, phase: 'expired', failure: safeFailure(error) };
          }
          if (authRetries >= 1 || attempt >= maxTotalAttempts || signal?.aborted) throw error;
          authRetries += 1;
          token = await within(this.accessToken(signal), signal);
          continue;
        }

        if (
          canRetryTransient &&
          transientRetries < 1 &&
          attempt < maxTotalAttempts &&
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
            await sleepWithSignal(boundedBackoff, signal);
          }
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
  }
  private accountParams() { return { CANO: this.credentials.account, ACNT_PRDT_CD: this.credentials.product }; }
  async quote(code: string, fresh: boolean | 'identified' = false): Promise<KisQuote> {
    const cached = this.quotes.get(code);
    if (!fresh && cached && this.now() - Date.parse(cached.receivedAt) < QUOTE_REFRESH_MS) return cached;
    const pending = this.quoteRequests.get(code);
    if (!fresh && pending) return pending;
    const request = this.loadQuote(code, fresh === 'identified');
    if (!fresh) this.quoteRequests.set(code, request);
    try {
      const quote = await request;
      if (this.quotes.size >= 100) this.quotes.delete(this.quotes.keys().next().value!);
      this.quotes.set(code, quote); return quote;
    } finally { if (!fresh) this.quoteRequests.delete(code); }
  }
  private async loadQuote(code: string, requireIdentity: boolean): Promise<KisQuote> {
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-price', 'FHKST01010100', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code });
    const parsed = z.object({ rt_cd: z.unknown().optional(), output: z.object({ stck_prpr: amount, prdy_ctrt: z.string().regex(/^-?\d+(\.\d+)?$/).transform(Number).refine(Number.isFinite), stck_mxpr: amount, stck_llam: amount, aspr_unit: amount, temp_stop_yn: z.enum(['Y', 'N']), acml_vol: amount.refine(Number.isSafeInteger).optional(), bstp_kor_isnm: z.string().optional(), sltr_yn: z.enum(['Y', 'N']).optional(), stck_shrn_iscd: z.string().optional() }) }).safeParse(data);
    if (!parsed.success || parsed.data.output.stck_prpr <= 0 || (parsed.data.output.stck_shrn_iscd !== undefined && parsed.data.output.stck_shrn_iscd !== code)) throw new Error('KIS 현재가 응답을 확인할 수 없습니다.');
    const q = parsed.data.output;
    if (requireIdentity && (parsed.data.rt_cd !== '0' || q.stck_shrn_iscd !== code)) throw new Error('KIS 시세의 성공 코드·응답 종목을 확인하세요.');
    return { code, price: q.stck_prpr, change: q.prdy_ctrt, upper: q.stck_mxpr, lower: q.stck_llam, tickSize: q.aspr_unit, stopped: q.temp_stop_yn === 'Y', receivedAt: new Date(this.now()).toISOString(), volume: q.acml_vol, sector: q.bstp_kor_isnm, liquidation: q.sltr_yn === undefined ? undefined : q.sltr_yn === 'Y' };
  }
  /**
   * 종목 최근 수정 일봉을 조회한다 (15초 TTL 캐시 · 동시 요청 합류 · 최대 100종목 상한).
   */
  async bars(code: string): Promise<KisBar[]> {
    const today = koreaDate();
    const cached = this.barsCache.get(code);
    if (cached && cached.sessionDate === today && Date.now() - cached.observedAt < MARKET_REFRESH_MS) {
      this.barsCache.delete(code);
      this.barsCache.set(code, cached);
      return cached.rows.map(r => ({ ...r }));
    }
    const pending = this.barRequests.get(code);
    if (pending) return (await pending).map(r => ({ ...r }));
    const request = this.loadBars(code);
    this.barRequests.set(code, request);
    try {
      const rows = await request;
      setBoundedCache(this.barsCache, code, { observedAt: Date.now(), sessionDate: koreaDate(), rows });
      return rows.map(r => ({ ...r }));
    } finally {
      this.barRequests.delete(code);
    }
  }
  private async loadBars(code: string): Promise<KisBar[]> {
    const start = new Date(); start.setUTCDate(start.getUTCDate() - 180);
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code, FID_INPUT_DATE_1: start.toISOString().slice(0, 10).replaceAll('-', ''), FID_INPUT_DATE_2: koreaDate(), FID_PERIOD_DIV_CODE: 'D', FID_ORG_ADJ_PRC: '0' });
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
    const validCode = codeSchema.parse(code);
    if (!fresh) {
      const cached = this.orderbooks.get(validCode);
      if (cached && this.now() - Date.parse(cached.observedAt) < ORDERBOOK_REFRESH_MS) {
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
      setBoundedCache(this.orderbooks, validCode, snapshot);
      return structuredClone(snapshot);
    } finally {
      if (!fresh) this.orderbookRequests.delete(validCode);
    }
  }
  private async loadOrderbook(code: string): Promise<KisOrderbook> {
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn', 'FHKST01010200', { FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code });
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
    return {
      code,
      asks,
      bids,
      totalAskQty,
      totalBidQty,
      asprTime,
      observedAt: new Date(this.now()).toISOString(),
      ...(expectedPrice !== undefined ? { expectedPrice } : {}),
    };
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
      return structuredClone(cached);
    }
    const pending = this.intradayRequests.get(validCode);
    if (pending) return structuredClone(await pending);
    const request = this.loadIntraday(validCode, notice);
    this.intradayRequests.set(validCode, request);
    try {
      const snapshot = await request;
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
    });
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
  async dailyPage(input: DailyInput, from: string, to: string): Promise<DailyPrice[]> {
    dailyInput.strip().parse(input); marketDate.parse(from); marketDate.parse(to);
    if (from < input.from || to > input.to || from > to) throw new Error('일봉 요청 기간이 올바르지 않습니다.');
    const { data } = await this.request('/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', {
      FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: input.code, FID_INPUT_DATE_1: from, FID_INPUT_DATE_2: to,
      FID_PERIOD_DIV_CODE: 'D', FID_ORG_ADJ_PRC: input.adjustment === 'adjusted' ? '0' : '1',
    }).catch(error => { throw new KisDataError('request', error instanceof Error ? error.message : 'KIS 일봉 요청에 실패했습니다.'); });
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
  async etfWeights(code: string) {
    const { data } = await this.request(
      '/uapi/etfetn/v1/quotations/inquire-component-stock-price',
      'FHKST121600C0',
      {
        FID_COND_MRKT_DIV_CODE: 'J',
        FID_INPUT_ISCD: code,
        FID_COND_SCR_DIV_CODE: '11216',
      },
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
  async buyingPower(code: string, price: number) {
    const { data } = await this.request('/uapi/domestic-stock/v1/trading/inquire-psbl-order', 'VTTC8908R', { ...this.accountParams(), PDNO: code, ORD_UNPR: String(price), ORD_DVSN: '01', CMA_EVLU_AMT_ICLD_YN: 'N', OVRS_ICLD_YN: 'N' });
    const parsed = z.object({ rt_cd: z.literal('0'), output: z.object({ nrcvb_buy_qty: amount.refine(Number.isSafeInteger), nrcvb_buy_amt: amount, ord_psbl_cash: amount }) }).safeParse(data);
    if (!parsed.success) throw new Error('KIS 미수 없는 주문 가능 수량을 확인하지 못했습니다.');
    return { qty: parsed.data.output.nrcvb_buy_qty, cash: Math.min(parsed.data.output.nrcvb_buy_amt, parsed.data.output.ord_psbl_cash) };
  }
  /**
   * KIS 모의투자 일별 주문·체결 내역(`VTTC0081R`)을 연속조회(`tr_cont` `'M'`/`'F'`, `ctx_area_fk100`/`ctx_area_nk100`) 끝까지 순회하여 반환한다.
   * - 정정·취소 원주문번호(`orgn_odno` → `originalBrokerId`, 빈 문자열·`0000000000` 제외) 및 평균체결가(`avg_prvs` → `avgFillPrice`)를 안전 파싱한다.
   * - 중간 페이지 오류, 커서 누락·반복, 비정상 `tr_cont`, 페이지 상한(`MAX_DAILY_ORDER_PAGES = 50`) 도달 시 즉시 예외를 던져 불완전 조회 결과가 원장에 반영되지 않게 차단한다.
   */
  async dailyOrders(date = koreaDate(), endDate = date): Promise<BrokerOrder[]> {
    marketDate.parse(date);
    marketDate.parse(endDate);
    if (date > endDate) {
      throw new Error('KIS 주문 조회 시작일이 종료일보다 늦습니다.');
    }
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
    for (let page = 0; page < MAX_DAILY_ORDER_PAGES; page++) {
      const { response, data } = await this.request('/uapi/domestic-stock/v1/trading/inquire-daily-ccld', 'VTTC0081R', { ...this.accountParams(), INQR_STRT_DT: date, INQR_END_DT: endDate, SLL_BUY_DVSN_CD: '00', PDNO: '', CCLD_DVSN: '00', INQR_DVSN: '00', INQR_DVSN_3: '00', ORD_GNO_BRNO: '', ODNO: '', INQR_DVSN_1: '', CTX_AREA_FK100: fk, CTX_AREA_NK100: nk, EXCG_ID_DVSN_CD: 'KRX' }, false, page ? 'N' : '');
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
  async cancelAll(id: string, organization: string, beforeSend: () => void) {
    brokerId.parse(id); organizationId.parse(organization);
    const { data } = await this.request('/uapi/domestic-stock/v1/trading/order-rvsecncl', 'VTTC0013U', {
      ...this.accountParams(), KRX_FWDG_ORD_ORGNO: organization, ORGN_ODNO: id,
      ORD_DVSN: '00', RVSE_CNCL_DVSN_CD: '02', ORD_QTY: '0', ORD_UNPR: '0', QTY_ALL_ORD_YN: 'Y', EXCG_ID_DVSN_CD: 'KRX',
    }, true, '', beforeSend);
    const receipt = z.object({ rt_cd: z.literal('0'), output: z.object({ ODNO: brokerId, KRX_FWDG_ORD_ORGNO: organizationId }) }).safeParse(data);
    if (!receipt.success) throw new Error('취소 응답을 확정할 수 없습니다. 재전송하지 마세요.');
  }
  async submit(input: Pick<PaperOrder, 'requestId' | 'code' | 'side' | 'qty' | 'price' | 'orderType'>, beforeSend?: BeforeSend) {
    const { data } = await this.request('/uapi/domestic-stock/v1/trading/order-cash', input.side === 'buy' ? 'VTTC0012U' : 'VTTC0011U', { ...this.accountParams(), PDNO: input.code, ORD_DVSN: 'orderType' in input && input.orderType === 'market' ? '01' : '00', ORD_QTY: String(input.qty), ORD_UNPR: String(input.price), EXCG_ID_DVSN_CD: 'KRX', SLL_TYPE: input.side === 'sell' ? '01' : '', CNDT_PRIC: '' }, true, '', beforeSend);
    const parsed = z.object({ rt_cd: z.literal('0'), output: z.object({ ODNO: brokerId, KRX_FWDG_ORD_ORGNO: organizationId }) }).safeParse(data);
    if (!parsed.success) throw new Error('주문 응답을 확정할 수 없습니다. 자동 재전송하지 않습니다.');
    return { brokerId: parsed.data.output.ODNO, organization: parsed.data.output.KRX_FWDG_ORD_ORGNO };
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
    if (this.approvalInFlight) return within(this.approvalInFlight, options?.signal);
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
    this.approvalInFlight = (async () => {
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
        options?.signal,
      );
      const parsed = z
        .object({ approval_key: z.string().refine(validSecret) })
        .safeParse(data);
      if (!parsed.success) {
        throw new KisFailure('KIS 모의 WebSocket 접속키 응답 계약을 확인할 수 없습니다.', 'contract');
      }
      const issuedAt = readNow();
      const issuedDay = new Date(issuedAt + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
      this.approvalKeyState = { value: parsed.data.approval_key, issuedAt, day: issuedDay };
      return parsed.data.approval_key;
    })();
    try {
      return await within(this.approvalInFlight, options?.signal);
    } finally {
      this.approvalInFlight = undefined;
    }
  }

  private async accessToken(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (!this.configured()) throw new KisFailure('KIS 모의 환경변수가 없거나 계좌 형식이 올바르지 않습니다. Infisical 주입을 확인하세요.', this.injection().phase === 'missing' ? 'missing' : 'invalid');
    if (this.token && this.token.until > Date.now()) return this.token.value;
    if (this.auth) return this.auth;
    if (Date.now() < this.nextAuthAt) throw this.authError ?? new KisFailure('KIS 인증 갱신 대기 중입니다. 1분 후 다시 확인하세요.', 'rate-limit');
    this.accountState.authentication = { ...this.accountState.authentication, phase: 'loading', failure: null };
    this.auth = (async () => {
      const { data } = await this.send('/oauth2/tokenP', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', appkey: this.credentials.key, appsecret: this.credentials.secret }) }, () => { this.nextAuthAt = Date.now() + 60_000; }, signal);
      const parsed = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() }).safeParse(data);
      if (!parsed.success) throw new KisFailure('KIS 모의 토큰 발급 응답 계약을 확인할 수 없습니다.', 'contract');
      const validUntil = new Date(Date.now() + Math.max(0, parsed.data.expires_in - 60) * 1000);
      if (!Number.isFinite(validUntil.getTime())) throw new KisFailure('KIS 모의 토큰 유효기간을 확인할 수 없습니다.', 'contract');
      this.token = { value: parsed.data.access_token, until: validUntil.getTime() };
      this.accountState.authentication = { phase: 'ready', lastSuccessAt: new Date().toISOString(), validUntil: validUntil.toISOString(), failure: null, retryAt: null };
      this.authError = undefined;
      return this.token.value;
    })();
    try { return await this.auth; }
    catch (error) {
      const failure = safeFailure(error);
      this.authError = new KisFailure(failure.message, failure.kind, failure);
      this.accountState.authentication = { ...this.accountState.authentication, phase: failure.kind === 'expired' ? 'expired' : 'error', failure };
      throw this.authError;
    }
    finally { this.auth = undefined; }
  }
  connection(): ConnectionState {
    const status = freshness(this.accountState.status);
    let authentication = authenticationStatus(this.accountState.authentication);
    authentication = { ...authentication, retryAt: authentication.phase !== 'ready' && Date.now() < this.nextAuthAt ? new Date(this.nextAuthAt).toISOString() : null };
    return structuredClone({ ...this.accountState, balanceSeconds:this.balanceSeconds, configured: this.configured(), injection: this.injection(), authentication, status, connected: status.phase === 'ready' });
  }
  async balance(fresh = false): Promise<ConnectionState> {
    if (!fresh && this.balanceRequest) return this.balanceRequest;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new KisFailure(`KIS 잔고 전체 조회 제한시간(${this.balanceSeconds}초)이 지났습니다. 상태를 확인한 뒤 수동 재조회하세요.`, 'network')), this.balanceSeconds * 1000);
    try {
      if (fresh) while (this.balanceRequest) await within(this.balanceRequest.catch(() => {}), controller.signal);
      controller.signal.throwIfAborted();
      this.accountState.checkStartedAt = new Date().toISOString();
      this.accountState.status = { ...this.accountState.status, phase: 'loading', complete: false, error: null, pages: 0 };
      this.accountState.failure = null;
      const request = this.loadBalance(controller.signal).catch(error => {
        const failure = safeFailure(error); const message = failure.message;
        const previous = this.accountState.status;
        this.accountState = { ...this.accountState, connected: false, message, failure, status: { ...previous, phase: previous.pages > 0 ? 'partial' : this.configured() ? 'error' : 'disconnected', complete: false, observedAt: new Date().toISOString(), error: message } };
        throw error instanceof KisFailure ? error : new KisFailure(message, failure.kind, failure);
      }).finally(() => {
        if (this.balanceRequest === request) this.balanceRequest = undefined;
      });
      this.balanceRequest = request;
      return await request;
    } finally { clearTimeout(timer); }
  }
  private async loadBalance(signal: AbortSignal): Promise<ConnectionState> {
    const positions: NonNullable<ConnectionState['balance']>['positions'] = [];
    let fk = '', nk = '', cash = 0, totalEquity = 0; const seen = new Set<string>();
    for (let page = 0; page < 50; page++) {
      const params = { ...this.accountParams(), AFHR_FLPR_YN: 'N', OFL_YN: '', INQR_DVSN: '02', UNPR_DVSN: '01', FUND_STTL_ICLD_YN: 'N', FNCG_AMT_AUTO_RDPT_YN: 'N', PRCS_DVSN: '00', CTX_AREA_FK100: fk, CTX_AREA_NK100: nk };
      const { response, data } = await this.request('/uapi/domestic-stock/v1/trading/inquire-balance', 'VTTC8434R', params, false, page ? 'N' : '', undefined, signal);
      signal.throwIfAborted();
      const parsed = balanceSchema.safeParse(data);
      if (!parsed.success) throw new KisFailure('KIS 모의 잔고 응답 계약이 일치하지 않습니다. 불완전 잔고는 표시하지 않습니다.', 'contract');
      this.accountState.status = { ...this.accountState.status, observedAt: new Date().toISOString(), pages: page + 1 };
      if (page > 0 && (cash !== parsed.data.output2[0].dnca_tot_amt || totalEquity !== parsed.data.output2[0].tot_evlu_amt)) throw new KisFailure('KIS 잔고 페이지 사이에 계좌 합계가 바뀌었습니다. 다시 조회하세요.', 'contract');
      cash = parsed.data.output2[0].dnca_tot_amt;
      totalEquity = parsed.data.output2[0].tot_evlu_amt;
      positions.push(...parsed.data.output1.filter(p => p.hldg_qty > 0).map(p => ({ code: p.pdno, name: p.prdt_name, qty: p.hldg_qty, ...(p.ord_psbl_qty !== undefined ? { sellable: p.ord_psbl_qty } : {}), average: p.pchs_avg_pric, price: p.prpr })));
      if (new Set(positions.map(p => p.code)).size !== positions.length) throw new KisFailure('KIS 잔고 페이지에 중복 종목이 있어 전체 잔고를 확정할 수 없습니다.', 'contract');
      if (!['M', 'F'].includes(response.headers.get('tr_cont') ?? '')) {
        const now = new Date().toISOString();
        this.accountState = { ...this.accountState, configured: true, mode: 'paper', connected: true, checkedAt: now, failure: null, message: 'KIS 모의 인증과 전체 잔고 조회 응답을 확인했습니다. 주문 검증은 별도입니다.', balance: { cash, totalEquity, positions }, status: { ...this.accountState.status, phase: 'ready', complete: true, observedAt: now, lastSuccessAt: now, error: null } };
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
