import { createHash, randomUUID } from 'node:crypto';
import {
  DOMESTIC_EQUITY_CODE_REGEX,
  ETF_PDF_ALLOWED_HOSTS,
  ETF_PDF_HOST_PACING_JITTER_MS,
  ETF_PDF_HOST_PACING_MS,
  ETF_PDF_MAX_STREAM_BYTES,
  ETF_PDF_MAX_SYNC_CODES,
  ETF_PDF_REQUEST_TIMEOUT_MS,
  ETF_SYMBOL_CODE_REGEX,
  KODEX_FID_REGEX,
  KRX_NON_EQUITY_BAND_CODE_REGEX,
  TIGER_KR7_ISIN_REGEX,
  etfPdfSyncInputSchema,
  evaluateEtfSnapshotFreshness,
  normalizeEtfAsOfDate,
  normalizePdfText,
  validateAndNormalizeEtfPdfRows,
  verifyEtfBasketInvariants,
  type EtfPdfAdapterSourceKind,
  type EtfPdfSourceKind,
  type RawEtfPdfRow,
  type VerifiedEtfConstituent,
} from '../shared/etf-pdf.ts';
import { checkCalendarFreshness, isoDay, krxTradingDates } from '../shared/krx-calendar.ts';
import { addDays, DEFAULT_SYNC_UNIVERSE_CODES, type MasterInstrument } from '../shared/market-data.ts';
import { type KisClient } from './kis.ts';
import { seoulDay } from './morning.ts';
import { redactSensitive } from './redact.ts';
import { previousKrxTradingDay, type Store, type StoredEtfConstituentSnapshotMeta } from './store.ts';

const ALLOWED_HOST_SET: ReadonlySet<string> = new Set(ETF_PDF_ALLOWED_HOSTS);

const KODEX_ORIGIN = 'https://www.samsungfund.com';
const KODEX_PRODUCT_LIST_PATH = '/api/v1/kodex/product.do';
const KODEX_PRODUCT_PDF_PREFIX = '/api/v1/kodex/product-pdf/';

const TIGER_ORIGIN = 'https://investments.miraeasset.com';
const TIGER_PDF_AJAX_PATH = '/tigeretf/ko/product/search/detail/pdfListAjax.ajax';
const TIGER_LIST_CNT = 500;

const STRICT_NUMERIC_TEXT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/** Cloudflare 챌린지/차단 HTML 본문 판별용 최대 선두 검사 크기 (`64 KiB`). */
const CLOUDFLARE_PEEK_MAX_BYTES = 64 * 1024;

/**
 * HTTP 200 응답(`text/html`)에서도 Cloudflare JS Detections(`/cdn-cgi/challenge-platform/scripts/jsd/...`) 정상 HTML 오탐 없이
 * 실제 Cloudflare 인터스티셜·턴스타일 챌린지만 식별하는 정규식(#463 M-1).
 */
const CLOUDFLARE_CHALLENGE_EXPLICIT_BODY_RE =
  /\/cdn-cgi\/challenge-platform\/(?:h\/[^"'\s<>]*\/)?orchestrate\/(?:chl_page|managed|jsch)|cf-browser-verification|__cf_chl_(?:opt|tk|rt_tk|f_tk)|_cf_chl_opt|challenges\.cloudflare\.com\/turnstile|<title>\s*Attention Required!\s*\|\s*Cloudflare\s*<\/title>|cf-error-details/i;

/**
 * 비정상 상태 코드(`403`/`503` 등)에서 Cloudflare 차단·챌린지 본문을 판별하는 정규식(`scripts/jsd/` 정상 스크립트는 제외).
 */
const CLOUDFLARE_CHALLENGE_BODY_RE =
  /\/cdn-cgi\/challenge-platform\/(?!scripts\/jsd\/)|cf-browser-verification|__cf_chl_(?:opt|tk|rt_tk|f_tk)|_cf_chl_opt|challenges\.cloudflare\.com\/turnstile|<title>\s*(?:Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare)\s*<\/title>|Enable JavaScript and cookies to continue|cf-error-details/i;

/** 호스트 서킷브레이커 `Retry-After` / 후속 쿨다운 최대 상한 (`15분`). */
export const MAX_ETF_PDF_HOST_COOLDOWN_MS = 15 * 60_000;

/** `kodex_api` HTTP 429(호출 제한) 발생 시 지수 백오프 최대 재시도 횟수 (`3회`). */
export const DEFAULT_KODEX_429_MAX_RETRIES = 3;
/** `kodex_api` HTTP 429 지수 백오프 기본 대기 시간 (`2,000ms` → `2s`, `4s`, `8s`). */
export const DEFAULT_KODEX_429_RETRY_BASE_DELAY_MS = 2_000;
/** `kodex_api` HTTP 429 백오프 지터 최대폭 (`500ms`). */
export const DEFAULT_KODEX_429_RETRY_JITTER_MS = 500;
/**
 * `kodex_api` HTTP 429 인라인 재시도 단일 대기 최대 상한 (`15,000ms`).
 * 비차단 호스트 서킷브레이커 쿨다운 상한(`MAX_ETF_PDF_HOST_COOLDOWN_MS = 15분`)과 분리하며,
 * `Retry-After`가 이 상한을 초과하면 인라인 대기 없이 즉시 서킷브레이커 쿨다운으로 전환한다.
 */
export const MAX_KODEX_429_INLINE_RETRY_DELAY_MS = 15_000;
/** 연속 KODEX ETF 종목 간 최소 페이싱 간격 (`2,500ms`). */
export const DEFAULT_KODEX_INTER_SYMBOL_PACING_MS = 2_500;

/** `tiger_ajax` `TIGER_SNAPSHOT_DRIFT` 감지 시 스냅샷 재수집 최대 재시도 횟수 (`3회`). */
export const DEFAULT_TIGER_DRIFT_MAX_RETRIES = 3;
/** `tiger_ajax` `TIGER_SNAPSHOT_DRIFT` 재수집 기본 대기 시간 (`500ms` → `500ms`, `1000ms`, `1500ms`). */
export const DEFAULT_TIGER_DRIFT_RETRY_BASE_DELAY_MS = 500;
/** `tiger_ajax` `TIGER_SNAPSHOT_DRIFT` 재수집 지터 최대폭 (`200ms`). */
export const DEFAULT_TIGER_DRIFT_RETRY_JITTER_MS = 200;

/**
 * 3순위 자동수집 풀에서 제외할 비-국내주식(레버리지·인버스·선물·원자재·해외·커버드콜·채권·TDF) ETF 명칭 판별 정규식(#424 · #462).
 * - 보유 포지션(1순위)·감시/후보 유니버스(2순위)·명시적 단건 코드 요청에는 적용하지 않으며,
 *   3순위 잔여 슬롯 채우기에서만 파생·비국내주식 ETF 자동 편입으로 인한 기본 CLI `exit 1`을 방지한다.
 */
const AUTO_SYNC_TIER3_EXCLUDED_ETF_NAME_RE =
  /(?:레버리지|인버스|곱버스|선물|원유|골드|실버|구리|농산물|탄소배출권|미국|차이나|중국|일본|인도|유로|유럽|독일|베트남|글로벌|선진국|신흥국|아시아|대만|홍콩|영국|호주|캐나다|브라질|멕시코|인도네시아|나스닥|다우존스|필라델피아|항셍|니케이|토픽스|해외|달러|엔화|유로화|위안화|유로스톡스|니프티|커버드콜|타겟프리미엄|타겟위클리|프리미엄배당|배당\+?\d*%?프리미엄|채권|국채|국고채|회사채|단기채|종합채|통안채|특수채|은행채|금융채|크레딧|하이일드|금리|머니마켓|단기자금|초단기|만기매칭|국채선물)|(?:^|[^A-Za-z])(?:2X|TDF|TRF|NASDAQ|S&P\s*500|CSI\s*300|FANG|STOXX|KOFR|SOFR|CD금리|MSCI\s*(?:World|EM|ACWI|EAFE|USA|US|Japan|China|Europe)|FTSE\s*(?:China|Europe|Developed|Emerging|US))(?=$|[^A-Za-z])/i;

/**
 * 3순위 자동수집 풀에서 제외해야 하는 비-국내주식(해외·커버드콜·채권·TDF) ETF 명칭 여부를 판별한다.
 */
export function isExcludedFromTier3AutoSync(name: string): boolean {
  const normalized = normalizePdfText(name);
  if (!normalized) return false;
  return AUTO_SYNC_TIER3_EXCLUDED_ETF_NAME_RE.test(normalized);
}

/** HTTP 입력 검증 오류(`400`) 또는 동시 실행 충돌(`409`) · 종료 중(`503`) 전용 예외. */
export class EtfPdfSyncHttpError extends Error {
  readonly status: 400 | 409 | 503;
  readonly reasonCode: string;
  constructor(status: 400 | 409 | 503, reasonCode: string, message: string) {
    super(message);
    this.name = 'EtfPdfSyncHttpError';
    this.status = status;
    this.reasonCode = reasonCode;
  }
}

/**
 * 요청/응답 URL이 고정 `https:` 프로토콜, 기본 포트(`443` / 빈 포트), 무자격증명,
 * 허용 호스트(`www.samsungfund.com`, `investments.miraeasset.com`)를 정확히 준수하는지 검증한다.
 */
export function isAllowedEtfPdfUpstreamUrl(rawUrl: string, expectedHost?: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  // WHATWG URL에서 https 기본 포트(:443)는 빈 문자열('')로 정규화되며 비표준 포트는 숫자가 남는다.
  if (parsed.port !== '') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (!ALLOWED_HOST_SET.has(parsed.hostname)) return false;
  if (expectedHost !== undefined && parsed.hostname !== expectedHost) return false;
  return true;
}

type SafeUpstreamErrorCode =
  | 'DISALLOWED_UPSTREAM_URL'
  | 'SERVICE_CLOSED'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_REDIRECT_BLOCKED'
  | 'UPSTREAM_RESPONSE_URL_MISMATCH'
  | 'UPSTREAM_HTTP_404'
  | 'UPSTREAM_HTTP_ERROR'
  | 'CONTENT_TYPE_MISMATCH'
  | 'UPSTREAM_PAYLOAD_TOO_LARGE'
  | 'UPSTREAM_NETWORK_ERROR';

type SafeUpstreamFetchResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly contentType: string;
      readonly bodyText: string;
      readonly byteLength: number;
    }
  | {
      readonly ok: false;
      readonly reasonCode: SafeUpstreamErrorCode;
      readonly httpStatus?: number;
      readonly detail: string;
    };

const HTML_ENTITY_SINGLE_PASS_RE =
  /&(?:nbsp|amp|lt|gt|quot|apos|#39|#(\d+)|#x([0-9a-f]+));/gi;

/**
 * 기본 HTML 엔티티를 단일 패스 콜백으로 디코딩한다(`&amp;quot;` 등의 이중 디코딩 방지).
 */
export function decodeBasicHtmlEntities(raw: string): string {
  return raw.replace(HTML_ENTITY_SINGLE_PASS_RE, (match, dec?: string, hex?: string) => {
    if (dec !== undefined) {
      const codePoint = Number.parseInt(dec, 10);
      return Number.isInteger(codePoint) && codePoint >= 32 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : '';
    }
    if (hex !== undefined) {
      const codePoint = Number.parseInt(hex, 16);
      return Number.isInteger(codePoint) && codePoint >= 32 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : '';
    }
    switch (match.toLowerCase()) {
      case '&nbsp;':
        return ' ';
      case '&amp;':
        return '&';
      case '&lt;':
        return '<';
      case '&gt;':
        return '>';
      case '&quot;':
        return '"';
      case '&apos;':
      case '&#39;':
        return "'";
      default:
        return match;
    }
  });
}

/**
 * 원천 PDF 셀 수치(수량·평가금액·비중)를 엄격 파싱한다.
 * - `null`/`undefined`/빈 문자열/`'-'`는 `null`(미제공)로 반환한다.
 * - 천 단위 쉼표를 제거한 뒤 정규 유한 실수 형식이 아니면 `Number.NaN`을 반환해 검증기가 즉시 `rejected` 처리하게 한다.
 */
export function parseOptionalPdfNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return raw;
  if (typeof raw !== 'string') return Number.NaN;
  const cleaned = normalizePdfText(raw);
  if (cleaned === '' || cleaned === '-') return null;
  const noCommas = cleaned.replaceAll(',', '');
  if (!STRICT_NUMERIC_TEXT_RE.test(noCommas)) return Number.NaN;
  return Number(noCommas);
}

function parseStrictNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const cleaned = normalizePdfText(raw);
    if (!/^\d+$/.test(cleaned)) return null;
    const n = Number(cleaned);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function computeVerifiedPayloadSha256(params: {
  etfCode: string;
  asOfDate: string;
  sourceKind: EtfPdfSourceKind;
  basis: 'eval_amount' | 'reported_ratio';
  equityWeight: number;
  cashWeight: number;
  nonEquityWeight: number;
  constituents: readonly VerifiedEtfConstituent[];
}): string {
  const canonical = {
    etfCode: params.etfCode,
    asOfDate: params.asOfDate,
    sourceKind: params.sourceKind,
    basis: params.basis,
    equityWeight: Number(params.equityWeight.toFixed(12)),
    cashWeight: Number(params.cashWeight.toFixed(12)),
    nonEquityWeight: Number(params.nonEquityWeight.toFixed(12)),
    constituents: params.constituents.map((c) => ({
      code: c.code,
      weight: Number(c.weight.toFixed(12)),
      shares: c.shares,
      evalAmount: c.evalAmount,
      reportedRatio: c.reportedRatio,
    })),
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function computeRejectedPayloadSha256(
  etfCode: string,
  asOfDate: string,
  sourceKind: EtfPdfSourceKind,
  reasonCode: string,
  rawSeed = '',
): string {
  return createHash('sha256')
    .update(`${etfCode}|${asOfDate}|${sourceKind}|rejected|${reasonCode}|${rawSeed}`, 'utf8')
    .digest('hex');
}

/**
 * 종목명·마스터 정보로부터 지원되는 공식 PDF 원천(`kodex_api` / `tiger_ajax`) 여부를 판별한다.
 */
export function detectSupportedEtfAdapterSource(
  instrument: Pick<MasterInstrument, 'code' | 'name' | 'kind'> | undefined,
  fallbackName?: string,
): EtfPdfAdapterSourceKind | null {
  if (instrument && instrument.kind !== 'etf') return null;
  const rawName = normalizePdfText(instrument?.name ?? fallbackName ?? '');
  if (!rawName) return null;
  if (/^(?:삼성\s*)?KODEX(?:\s|$|[0-9A-Za-z가-힣(])/i.test(rawName)) {
    return 'kodex_api';
  }
  if (/^(?:미래에셋\s*)?TIGER(?:\s|$|[0-9A-Za-z가-힣(])/i.test(rawName)) {
    return 'tiger_ajax';
  }
  return null;
}

/**
 * 입력 종목코드 배열을 `/^[0-9A-Z]{6}$/` 검증 및 순서 보존 중복 제거하고,
 * 명시 요청이 `50`개를 초과하면 무음 절삭 없이 `EtfPdfSyncHttpError(400)`를 던진다.
 */
export function validateAndDeduplicateExplicitEtfCodes(rawCodes: readonly string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const raw of rawCodes) {
    if (typeof raw !== 'string') {
      throw new EtfPdfSyncHttpError(
        400,
        'INVALID_ETF_CODE',
        '종목코드는 6자리 대문자 영숫자 문자열이어야 합니다.',
      );
    }
    const trimmed = raw.trim();
    if (!ETF_SYMBOL_CODE_REGEX.test(trimmed)) {
      throw new EtfPdfSyncHttpError(
        400,
        'INVALID_ETF_CODE',
        '종목코드 형식이 올바르지 않습니다(6자리 영숫자 필요).',
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  if (deduped.length > ETF_PDF_MAX_SYNC_CODES) {
    throw new EtfPdfSyncHttpError(
      400,
      'TOO_MANY_CODES',
      `한 번에 최대 ${ETF_PDF_MAX_SYNC_CODES}개 종목까지만 요청할 수 있습니다(요청 ${deduped.length}개).`,
    );
  }
  return deduped;
}

export interface EtfPdfSymbolSyncOutcome {
  readonly code: string;
  readonly sourceKind: EtfPdfAdapterSourceKind | null;
  readonly outcome: 'verified' | 'rejected' | 'unsupported';
  readonly action?: 'inserted' | 'refreshed_unchanged' | 'replaced_verified' | 'recorded_rejected';
  readonly asOfDate: string | null;
  readonly snapshotId: number | null;
  readonly constituentCount: number;
  readonly equityWeight: number;
  readonly cashWeight: number;
  readonly nonEquityWeight: number;
  readonly usedPrevTradingDayFallback: boolean;
  readonly reasonCode: string | null;
  readonly message: string;
}

export interface EtfPdfSyncRunSummary {
  readonly syncRunId: string;
  readonly trigger: 'manual' | 'pre_open' | 'post_close';
  readonly targetDate: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly totalRequested: number;
  readonly verifiedCount: number;
  readonly rejectedCount: number;
  readonly unsupportedCount: number;
  readonly results: readonly EtfPdfSymbolSyncOutcome[];
  readonly concurrentJoinDisposition?:
    | 'joined_matching_scope'
    | 'executed_followup_after_wait'
    | 'skipped_concurrent_different_scope';
}

/** `onConcurrent: 'join'`에서 범위 불일치 선행 실행 완료를 대기하는 기본 상한(15초). */
export const DEFAULT_ETF_PDF_JOIN_WAIT_TIMEOUT_MS = 15_000;

export interface EtfPdfSyncServiceOptions {
  readonly store: Store;
  readonly transport?: typeof fetch;
  readonly now?: () => number;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly hostPacingMs?: number;
  readonly hostPacingJitterMs?: number;
  readonly kodex429MaxRetries?: number;
  readonly kodex429RetryBaseDelayMs?: number;
  readonly kodex429RetryJitterMs?: number;
  readonly kodexInterSymbolPacingMs?: number;
  readonly tigerDriftMaxRetries?: number;
  readonly tigerDriftRetryBaseDelayMs?: number;
  readonly tigerDriftRetryJitterMs?: number;
  readonly randomFn?: () => number;
  readonly requestTimeoutMs?: number;
  readonly maxStreamBytes?: number;
  readonly joinWaitTimeoutMs?: number;
  /** 서킷브레이커 트립 후 다음 `sync()` 실행 간 유지할 기본 호스트 쿨다운 ms (`Retry-After` 헤더가 더 길면 헤더 우선, 기본 `0` · #463 M-4). */
  readonly hostCooldownMs?: number;
  /** 비치명 파싱 폴백(예: 비정상 `pdfBaseDate` → `fixDate`) 구조화 경고 콜백(#463 N-2). */
  readonly onWarn?: (warning: { readonly code: string; readonly etfCode: string; readonly detail: string }) => void;
  /** KIS 큐·토큰을 호출하지 않고 메모리상 현재 보유 종목코드만 읽기 전용으로 조회하는 콜백. */
  readonly getHeldCodes?: () => readonly string[];
  /** 현재 계좌 지문(메모리 조회 전용 · KIS 네트워크 비호출). */
  readonly getAccountFingerprint?: () => string;
}

export class EtfPdfSyncService {
  private readonly store: Store;
  private readonly transport: typeof fetch;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly hostPacingMs: number;
  private readonly hostPacingJitterMs: number;
  private readonly kodex429MaxRetries: number;
  private readonly kodex429RetryBaseDelayMs: number;
  private readonly kodex429RetryJitterMs: number;
  private readonly kodexInterSymbolPacingMs: number;
  private readonly tigerDriftMaxRetries: number;
  private readonly tigerDriftRetryBaseDelayMs: number;
  private readonly tigerDriftRetryJitterMs: number;
  private readonly randomFn: () => number;
  private readonly requestTimeoutMs: number;
  private readonly maxStreamBytes: number;
  private readonly defaultJoinWaitTimeoutMs: number;
  private readonly hostCooldownMs: number;
  private readonly onWarn?: (warning: { readonly code: string; readonly etfCode: string; readonly detail: string }) => void;
  private readonly getHeldCodes?: () => readonly string[];
  private readonly getAccountFingerprint?: () => string;

  private closed = false;
  private activeRun: {
    readonly syncRunId: string;
    readonly trigger: 'manual' | 'pre_open' | 'post_close';
    readonly targetDate: string;
    readonly isAutoScope: boolean;
    readonly codesSet: ReadonlySet<string>;
    readonly startedAt: string;
    readonly promise: Promise<EtfPdfSyncRunSummary>;
  } | null = null;
  private lastCompletedRun: EtfPdfSyncRunSummary | null = null;
  private lastSkippedConcurrentJoin: EtfPdfSyncRunSummary | null = null;
  private readonly activeAborts = new Set<AbortController>();
  private readonly pendingSleepCancels = new Set<() => void>();
  private readonly lastHostFetchCompletedAtMs = new Map<string, number>();
  private lastKodexSymbolCompletedAtMs: number | null = null;
  private readonly hostChains = new Map<string, Promise<void>>();
  /** 현재 동기화 실행(`sync()`) 중 429·Cloudflare 챌린지로 차단된 호스트 서킷브레이커 맵. */
  private readonly trippedHostsInRun = new Map<
    string,
    { readonly httpStatus?: number; readonly detail: string }
  >();
  /** `Retry-After` 또는 `hostCooldownMs`에 의해 run 경계를 넘어 유지되는 호스트 쿨다운 맵(#463 M-4). */
  private readonly hostCooldownUntilMs = new Map<
    string,
    { readonly untilMs: number; readonly httpStatus?: number; readonly detail: string }
  >();

  constructor(options: EtfPdfSyncServiceOptions) {
    this.store = options.store;
    this.transport = options.transport ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.sleepFn =
      options.sleepFn ??
      ((ms: number) =>
        new Promise<void>((resolveSleep) => {
          if (this.closed || ms <= 0) {
            resolveSleep();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(t);
            this.pendingSleepCancels.delete(finish);
            resolveSleep();
          };
          const t = setTimeout(finish, ms);
          t.unref?.();
          this.pendingSleepCancels.add(finish);
        }));
    this.hostPacingMs = options.hostPacingMs ?? ETF_PDF_HOST_PACING_MS;
    this.hostPacingJitterMs =
      options.hostPacingJitterMs ?? (this.hostPacingMs > 0 ? ETF_PDF_HOST_PACING_JITTER_MS : 0);
    this.kodex429MaxRetries = Math.max(
      0,
      Math.min(5, Math.trunc(options.kodex429MaxRetries ?? DEFAULT_KODEX_429_MAX_RETRIES)),
    );
    this.kodex429RetryBaseDelayMs = Math.max(
      0,
      options.kodex429RetryBaseDelayMs ?? DEFAULT_KODEX_429_RETRY_BASE_DELAY_MS,
    );
    this.kodex429RetryJitterMs = Math.max(
      0,
      options.kodex429RetryJitterMs ??
        (this.kodex429RetryBaseDelayMs > 0 ? DEFAULT_KODEX_429_RETRY_JITTER_MS : 0),
    );
    this.kodexInterSymbolPacingMs = Math.max(
      0,
      options.kodexInterSymbolPacingMs ??
        (this.hostPacingMs > 0 ? DEFAULT_KODEX_INTER_SYMBOL_PACING_MS : 0),
    );
    this.tigerDriftMaxRetries = Math.max(
      0,
      Math.min(5, Math.trunc(options.tigerDriftMaxRetries ?? DEFAULT_TIGER_DRIFT_MAX_RETRIES)),
    );
    this.tigerDriftRetryBaseDelayMs = Math.max(
      0,
      options.tigerDriftRetryBaseDelayMs ?? DEFAULT_TIGER_DRIFT_RETRY_BASE_DELAY_MS,
    );
    this.tigerDriftRetryJitterMs = Math.max(
      0,
      options.tigerDriftRetryJitterMs ??
        (this.tigerDriftRetryBaseDelayMs > 0 ? DEFAULT_TIGER_DRIFT_RETRY_JITTER_MS : 0),
    );
    this.randomFn = options.randomFn ?? Math.random;
    this.requestTimeoutMs = options.requestTimeoutMs ?? ETF_PDF_REQUEST_TIMEOUT_MS;
    this.maxStreamBytes = options.maxStreamBytes ?? ETF_PDF_MAX_STREAM_BYTES;
    this.defaultJoinWaitTimeoutMs =
      options.joinWaitTimeoutMs ?? DEFAULT_ETF_PDF_JOIN_WAIT_TIMEOUT_MS;
    this.hostCooldownMs = Math.max(0, Math.min(MAX_ETF_PDF_HOST_COOLDOWN_MS, options.hostCooldownMs ?? 0));
    this.onWarn = options.onWarn;
    this.getHeldCodes = options.getHeldCodes;
    this.getAccountFingerprint = options.getAccountFingerprint;
  }

  get running(): boolean {
    return !this.closed && this.activeRun !== null;
  }

  canWriteStore(): boolean {
    return !this.closed && this.store.isOpen;
  }

  status(): {
    running: boolean;
    active: {
      syncRunId: string;
      trigger: 'manual' | 'pre_open' | 'post_close';
      targetDate: string;
      startedAt: string;
    } | null;
    lastCompleted: EtfPdfSyncRunSummary | null;
    lastSkippedConcurrentJoin: EtfPdfSyncRunSummary | null;
  } {
    return {
      running: this.running,
      active: this.activeRun
        ? {
            syncRunId: this.activeRun.syncRunId,
            trigger: this.activeRun.trigger,
            targetDate: this.activeRun.targetDate,
            startedAt: this.activeRun.startedAt,
          }
        : null,
      lastCompleted: this.lastCompletedRun,
      lastSkippedConcurrentJoin: this.lastSkippedConcurrentJoin,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const ctrl of this.activeAborts) {
      try {
        ctrl.abort();
      } catch {
        // 종료 시 중단 예외 격리
      }
    }
    this.activeAborts.clear();
    for (const cancelSleep of [...this.pendingSleepCancels]) {
      try {
        cancelSleep();
      } catch {
        // 종료 시 대기 해제 예외 격리
      }
    }
    this.pendingSleepCancels.clear();
  }

  async waitForIdle(): Promise<void> {
    if (this.activeRun) {
      await this.activeRun.promise.catch(() => {});
    }
  }

  /**
   * 자동 수집 시 `50`개 상한을 `보유 포지션 ETF → 감시·후보 유니버스 ETF → 기타 지원 ETF` 순으로 우선 배정한다.
   */
  selectAutoSyncEtfCodes(targetDateCompact: string): string[] {
    const master = this.store.masterData();
    const state = this.store.read();
    const instruments = new Map<string, MasterInstrument>(
      master.instruments.map((i) => [i.code, i]),
    );
    const seedEtfNames = new Map<string, string>(
      state.instruments.filter((i) => i.market === 'ETF').map((i) => [i.code, i.name]),
    );

    const isEtfCode = (code: string): boolean => {
      if (!ETF_SYMBOL_CODE_REGEX.test(code)) return false;
      const m = instruments.get(code);
      if (m) return m.kind === 'etf' && m.liquidation !== true;
      return seedEtfNames.has(code);
    };

    const isSupportedEtf = (code: string): boolean => {
      if (!isEtfCode(code)) return false;
      const m = instruments.get(code);
      const adapter = detectSupportedEtfAdapterSource(m, seedEtfNames.get(code));
      if (adapter === 'tiger_ajax') {
        return Boolean(m && TIGER_KR7_ISIN_REGEX.test(m.isin));
      }
      return adapter === 'kodex_api';
    };

    const ordered: string[] = [];
    const seen = new Set<string>();
    const pushIfEligible = (code: string, requireSupported = false) => {
      if (!ETF_SYMBOL_CODE_REGEX.test(code) || seen.has(code)) return;
      if (!isEtfCode(code)) return;
      if (requireSupported && !isSupportedEtf(code)) return;
      if (!isSupportedEtf(code)) return;
      seen.add(code);
      ordered.push(code);
    };

    // 1순위: 보유 포지션 ETF (KIS 캐시 잔고 + 로컬 원장 포지션 + 이월 보유)
    const heldFromConn = this.getHeldCodes?.() ?? [];
    for (const code of heldFromConn) pushIfEligible(code);
    for (const pos of state.positions) {
      if (pos.qty > 0) pushIfEligible(pos.code);
    }
    const accountFp = this.getAccountFingerprint?.() ?? 'unconfigured';
    const dayIso = isoDay(targetDateCompact);
    if (checkCalendarFreshness(targetDateCompact).fresh) {
      for (const carryCode of this.store.carryPreviewCodes(accountFp, dayIso, `next:${dayIso}`)) {
        pushIfEligible(carryCode);
      }
    }

    // 2순위: 감시·후보 유니버스 ETF (코어 28종목 유니버스 내 ETF 6종 최우선 + 관심종목 + 전략 + 장전 후보)
    for (const coreCode of DEFAULT_SYNC_UNIVERSE_CODES) {
      pushIfEligible(coreCode);
    }
    for (const code of state.watchlist) {
      pushIfEligible(code);
    }
    for (const strat of state.strategies) {
      pushIfEligible(strat.code);
    }
    const morning = this.store.morning(accountFp, dayIso);
    if (morning) {
      for (const h of morning.holdings) pushIfEligible(h.code);
      for (const c of morning.candidates) pushIfEligible(c.code);
      for (const w of morning.watch) pushIfEligible(w.code);
    }
    if (checkCalendarFreshness(targetDateCompact).fresh) {
      const recentDays = krxTradingDates(addDays(targetDateCompact, -30), targetDateCompact)
        .slice(-5)
        .reverse()
        .map(isoDay);
      if (recentDays.length > 0) {
        for (const candCode of this.store.syncCandidateCodes(accountFp, recentDays)) {
          pushIfEligible(candCode);
        }
      }
    }

    // 3순위: 기타 지원 국내주식 ETF (해외·커버드콜·채권·TDF 제외, 거래정지 아닌 종목 코드 오름차순)
    const remainingSupported = master.instruments
      .filter(
        (i) =>
          i.kind === 'etf' &&
          i.tradingHalted !== true &&
          i.liquidation !== true &&
          !isExcludedFromTier3AutoSync(i.name),
      )
      .map((i) => i.code)
      .sort((a, b) => a.localeCompare(b));
    for (const code of remainingSupported) {
      if (ordered.length >= ETF_PDF_MAX_SYNC_CODES) break;
      pushIfEligible(code, true);
    }

    return ordered.slice(0, ETF_PDF_MAX_SYNC_CODES);
  }

  private computeBoundedJitter(maxJitterMs: number): number {
    if (maxJitterMs <= 0) return 0;
    const rawRand = this.randomFn();
    const clampedRand = Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : 0;
    return Math.floor(clampedRand * maxJitterMs);
  }

  /**
   * 기본 `setTimeout` 및 외부 주입 `sleepFn` 모두에서 `close()` 호출 시 즉시 대기를 해소하는 중단 가능 대기 헬퍼.
   */
  private interruptibleSleep(ms: number): Promise<void> {
    if (this.closed || ms <= 0) return Promise.resolve();
    return new Promise<void>((resolveWait) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.pendingSleepCancels.delete(finish);
        resolveWait();
      };
      this.pendingSleepCancels.add(finish);
      void this.sleepFn(ms).finally(finish);
    });
  }

  /**
   * 연속 KODEX ETF(`www.samsungfund.com`) 수집 시 종목 간 최소 페이싱 필요 대기 시간(ms)을 동기 계산한다.
   * 대기 불필요(`0ms`)일 때 불필요한 마이크로태스크 지연을 만들지 않도록 동기로 판정한다.
   */
  private computeKodexInterSymbolWaitMs(): { readonly waitMs: number; readonly requiredGapMs: number } {
    if (
      this.kodexInterSymbolPacingMs <= 0 ||
      this.lastKodexSymbolCompletedAtMs === null ||
      this.getActiveHostTrip('www.samsungfund.com') ||
      !this.canWriteStore()
    ) {
      return { waitMs: 0, requiredGapMs: 0 };
    }
    const jitterMs = this.computeBoundedJitter(this.hostPacingJitterMs);
    const requiredGapMs = this.kodexInterSymbolPacingMs + jitterMs;
    const elapsed = Date.now() - this.lastKodexSymbolCompletedAtMs;
    return {
      waitMs: elapsed < requiredGapMs ? requiredGapMs - elapsed : 0,
      requiredGapMs,
    };
  }

  private getActiveHostTrip(hostname: string): { readonly httpStatus?: number; readonly detail: string } | null {
    const inRun = this.trippedHostsInRun.get(hostname);
    if (inRun) return inRun;
    const cd = this.hostCooldownUntilMs.get(hostname);
    if (!cd) return null;
    if (this.now() >= cd.untilMs) { this.hostCooldownUntilMs.delete(hostname); return null; }
    return { httpStatus: cd.httpStatus, detail: `${cd.detail} (cooldown)` };
  }

  private parseRetryAfterCooldownMs(rawHeader: string | null): number {
    const t = rawHeader?.trim() ?? '';
    if (!t) return 0;
    if (/^\d+$/.test(t)) return Math.min(MAX_ETF_PDF_HOST_COOLDOWN_MS, Number.parseInt(t, 10) * 1_000);
    const parsedDate = Date.parse(t);
    return Number.isFinite(parsedDate) ? Math.max(0, Math.min(MAX_ETF_PDF_HOST_COOLDOWN_MS, parsedDate - this.now())) : 0;
  }

  private tripHostCircuitBreaker(hostname: string, httpStatus: number | undefined, detail: string, retryAfter: string | null = null): void {
    const normalizedStatus = httpStatus !== undefined && httpStatus >= 400 ? httpStatus : undefined;
    if (!this.trippedHostsInRun.has(hostname)) this.trippedHostsInRun.set(hostname, { httpStatus: normalizedStatus, detail });
    const cooldownMs = Math.max(this.hostCooldownMs, this.parseRetryAfterCooldownMs(retryAfter));
    if (cooldownMs > 0) this.hostCooldownUntilMs.set(hostname, { untilMs: this.now() + cooldownMs, httpStatus: normalizedStatus, detail });
  }

  /**
   * 비정상·챌린지 의심 응답 본문의 선두 일부(`maxBytes`)만 안전하게 읽어 Cloudflare 챌린지 여부를 검사한다.
   */
  private async peekBoundedBodyText(
    response: Response,
    signal: AbortSignal,
    maxBytes: number,
  ): Promise<string> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (totalBytes < maxBytes) {
        if (signal.aborted) break;
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const remaining = maxBytes - totalBytes;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          totalBytes += slice.byteLength;
          if (totalBytes >= maxBytes) break;
        }
      }
    } catch {
      // 선두 스캔 중 스트림 오류는 빈 문자열로 폴백
    } finally {
      await reader.cancel().catch(() => {});
    }
    return chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
  }

  /**
   * 호스트별 직렬 실행 및 **응답 완료 후** 최소 `hostPacingMs + jitter`(기본 `1500ms + [0, 500]ms`) 간격을 보장한다.
   * RTT가 길어져도 이전 응답 완료 시점부터 경과 시간을 계산하므로 0ms 연사가 발생하지 않는다.
   */
  private async scheduleHostSlot<T>(hostname: string, run: () => Promise<T>): Promise<T> {
    const prev = this.hostChains.get(hostname) ?? Promise.resolve();
    let releaseNext!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      releaseNext = resolveGate;
    });
    this.hostChains.set(hostname, prev.then(() => gate));

    await prev;
    let executedUpstream = false;
    try {
      if (!this.getActiveHostTrip(hostname) && this.canWriteStore() && this.hostPacingMs > 0) {
        const lastCompletedAt = this.lastHostFetchCompletedAtMs.get(hostname);
        if (lastCompletedAt !== undefined) {
          const rawRand = this.randomFn();
          const clampedRand = Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : 0;
          const jitterMs =
            this.hostPacingJitterMs > 0 ? Math.floor(clampedRand * this.hostPacingJitterMs) : 0;
          const requiredGapMs = this.hostPacingMs + jitterMs;
          const elapsed = Date.now() - lastCompletedAt;
          if (elapsed < requiredGapMs) {
            await this.interruptibleSleep(requiredGapMs - elapsed);
          }
        }
      }
      executedUpstream = !this.getActiveHostTrip(hostname) && this.canWriteStore();
      return await run();
    } finally {
      if (executedUpstream && !this.getActiveHostTrip(hostname)) {
        this.lastHostFetchCompletedAtMs.set(hostname, Date.now());
      }
      releaseNext();
    }
  }

  /**
   * 고정 HTTPS(443) allowlist, `redirect: 'error'` + 응답 `redirected`/`3xx`/`location`/`url` 재검증,
   * `10s` 타임아웃, 압축 해제 후 누적 스트리밍 `1 MiB` 상한, `Content-Type` 검증,
   * 429·Cloudflare 챌린지 호스트 서킷브레이커(비우회)를 수행한다.
   * 어떠한 업스트림 네트워크/프로토콜 오류에서도 예외를 외부로 던지지 않고 정규화 실패 코드를 반환한다.
   */
  private async fetchSafeUpstream(
    requestUrl: string,
    options: {
      method: 'GET' | 'POST';
      expectedContentType: 'json' | 'html';
      headers?: Readonly<Record<string, string>>;
      body?: string;
    },
  ): Promise<SafeUpstreamFetchResult> {
    if (!this.canWriteStore()) {
      return {
        ok: false,
        reasonCode: 'SERVICE_CLOSED',
        detail: '서비스 종료 중으로 외부 수집을 중단했습니다.',
      };
    }

    if (!isAllowedEtfPdfUpstreamUrl(requestUrl)) {
      return {
        ok: false,
        reasonCode: 'DISALLOWED_UPSTREAM_URL',
        detail: '허용되지 않은 외부 호스트·포트·프로토콜 요청이 차단되었습니다.',
      };
    }
    const parsedReqUrl = new URL(requestUrl);
    const preTripped = this.getActiveHostTrip(parsedReqUrl.hostname);
    if (preTripped) {
      return {
        ok: false,
        reasonCode: 'UPSTREAM_HTTP_ERROR',
        ...(preTripped.httpStatus !== undefined ? { httpStatus: preTripped.httpStatus } : {}),
        detail: `호스트(${parsedReqUrl.hostname}) 서킷브레이커 작동 중으로 요청을 즉시 중단했습니다(${preTripped.detail}).`,
      };
    }

    return await this.scheduleHostSlot(parsedReqUrl.hostname, async () => {
      const isKodexHost = parsedReqUrl.hostname === 'www.samsungfund.com';
      const max429Retries = isKodexHost ? this.kodex429MaxRetries : 0;

      for (let attempt = 0; ; attempt += 1) {
        if (!this.canWriteStore()) {
          return {
            ok: false,
            reasonCode: 'SERVICE_CLOSED',
            detail: '서비스 종료 중으로 외부 수집을 중단했습니다.',
          };
        }

        const trippedAfterWait = this.getActiveHostTrip(parsedReqUrl.hostname);
        if (trippedAfterWait) {
          return {
            ok: false,
            reasonCode: 'UPSTREAM_HTTP_ERROR',
            ...(trippedAfterWait.httpStatus !== undefined
              ? { httpStatus: trippedAfterWait.httpStatus }
              : {}),
            detail: `호스트(${parsedReqUrl.hostname}) 서킷브레이커 작동 중으로 요청을 즉시 중단했습니다(${trippedAfterWait.detail}).`,
          };
        }

        const controller = new AbortController();
        this.activeAborts.add(controller);
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, this.requestTimeoutMs);
        timer.unref?.();
        let retryBackoffMs: number | null = null;

        try {
          const response = await this.transport(requestUrl, {
            method: options.method,
            redirect: 'error',
            signal: controller.signal,
            headers: {
              'User-Agent':
                'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              ...(options.headers ?? {}),
            },
            ...(options.body !== undefined ? { body: options.body } : {}),
          });

          const cancelBody = async () => {
            try {
              await response.body?.cancel();
            } catch {
              // 스트림 정리 예외 무시
            }
          };

          if (
            response.redirected ||
            (response.status >= 300 && response.status < 400) ||
            response.headers.get('location') !== null
          ) {
            await cancelBody();
            return {
              ok: false,
              reasonCode: 'UPSTREAM_REDIRECT_BLOCKED',
              httpStatus: response.status,
              detail: '외부 응답 리다이렉트가 보안 정책에 의해 차단되었습니다.',
            };
          }

          if (
            typeof response.url === 'string' &&
            response.url.length > 0 &&
            !isAllowedEtfPdfUpstreamUrl(response.url, parsedReqUrl.hostname)
          ) {
            await cancelBody();
            return {
              ok: false,
              reasonCode: 'UPSTREAM_RESPONSE_URL_MISMATCH',
              httpStatus: response.status,
              detail: '외부 응답 최종 URL 출처 검증에 실패했습니다.',
            };
          }

          const cfMitigated = response.headers.get('cf-mitigated');
          const hasCfMitigated = typeof cfMitigated === 'string' && cfMitigated.trim().length > 0;
          if (hasCfMitigated) {
            await cancelBody();
            const reason = `cf-mitigated:${cfMitigated!.trim()}`;
            this.tripHostCircuitBreaker(
              parsedReqUrl.hostname,
              response.status,
              reason,
              response.headers.get('retry-after'),
            );
            return {
              ok: false,
              reasonCode: 'UPSTREAM_HTTP_ERROR',
              httpStatus: response.status,
              detail: `외부 원천 제한·챌린지(${reason})가 감지되어 호스트 서킷브레이커를 작동했습니다.`,
            };
          }

          if (response.status === 429) {
            const retryAfterRaw = response.headers.get('retry-after');
            const snippet429 = await this.peekBoundedBodyText(
              response,
              controller.signal,
              CLOUDFLARE_PEEK_MAX_BYTES,
            );
            if (CLOUDFLARE_CHALLENGE_BODY_RE.test(snippet429)) {
              this.tripHostCircuitBreaker(
                parsedReqUrl.hostname,
                429,
                'HTTP 429 Cloudflare challenge',
                retryAfterRaw,
              );
              return {
                ok: false,
                reasonCode: 'UPSTREAM_HTTP_ERROR',
                httpStatus: 429,
                detail:
                  '외부 원천 Cloudflare 챌린지(HTTP 429)가 감지되어 호스트 서킷브레이커를 작동했습니다.',
              };
            }

            const retryAfterMs = this.parseRetryAfterCooldownMs(retryAfterRaw);
            if (retryAfterMs > MAX_KODEX_429_INLINE_RETRY_DELAY_MS) {
              const reason = `HTTP 429 (Retry-After ${Math.ceil(retryAfterMs / 1_000)}s > 인라인 상한)`;
              this.tripHostCircuitBreaker(parsedReqUrl.hostname, 429, reason, retryAfterRaw);
              return {
                ok: false,
                reasonCode: 'UPSTREAM_HTTP_ERROR',
                httpStatus: 429,
                detail: `외부 원천 제한·챌린지(${reason})가 감지되어 호스트 서킷브레이커를 작동했습니다.`,
              };
            }

            if (attempt < max429Retries) {
              const expDelayMs = this.kodex429RetryBaseDelayMs * 2 ** attempt;
              const jitterMs = this.computeBoundedJitter(this.kodex429RetryJitterMs);
              retryBackoffMs = Math.min(
                MAX_KODEX_429_INLINE_RETRY_DELAY_MS,
                Math.max(expDelayMs + jitterMs, retryAfterMs),
              );
            } else {
              const reason =
                max429Retries > 0 ? `HTTP 429 (재시도 ${max429Retries}회 소진)` : 'HTTP 429';
              this.tripHostCircuitBreaker(parsedReqUrl.hostname, 429, reason, retryAfterRaw);
              return {
                ok: false,
                reasonCode: 'UPSTREAM_HTTP_ERROR',
                httpStatus: 429,
                detail: `외부 원천 제한·챌린지(${reason})가 감지되어 호스트 서킷브레이커를 작동했습니다.`,
              };
            }
          }

          if (retryBackoffMs === null) {

        if (response.status === 404) {
          await cancelBody();
          return {
            ok: false,
            reasonCode: 'UPSTREAM_HTTP_404',
            httpStatus: 404,
            detail: '외부 원천에서 대상 ETF 문서를 찾지 못했습니다(HTTP 404).',
          };
        }

        if (!response.ok) {
          const errorSnippet = await this.peekBoundedBodyText(
            response,
            controller.signal,
            CLOUDFLARE_PEEK_MAX_BYTES,
          );
          if (CLOUDFLARE_CHALLENGE_BODY_RE.test(errorSnippet)) {
            this.tripHostCircuitBreaker(
              parsedReqUrl.hostname,
              response.status,
              `HTTP ${response.status} Cloudflare challenge`,
              response.headers.get('retry-after'),
            );
            return {
              ok: false,
              reasonCode: 'UPSTREAM_HTTP_ERROR',
              httpStatus: response.status,
              detail: `외부 원천 Cloudflare 챌린지(HTTP ${response.status})가 감지되어 호스트 서킷브레이커를 작동했습니다.`,
            };
          }
          return {
            ok: false,
            reasonCode: 'UPSTREAM_HTTP_ERROR',
            httpStatus: response.status,
            detail: `외부 원천이 비정상 상태 코드(HTTP ${response.status})를 반환했습니다.`,
          };
        }

        const contentType = response.headers.get('content-type') ?? '';
        const ctValid =
          options.expectedContentType === 'json'
            ? /\bapplication\/json\b|\+json\b/i.test(contentType)
            : /\btext\/html\b/i.test(contentType);
        if (!ctValid) {
          if (/\btext\/html\b/i.test(contentType)) {
            const htmlSnippet = await this.peekBoundedBodyText(
              response,
              controller.signal,
              CLOUDFLARE_PEEK_MAX_BYTES,
            );
            if (CLOUDFLARE_CHALLENGE_EXPLICIT_BODY_RE.test(htmlSnippet)) {
              this.tripHostCircuitBreaker(
                parsedReqUrl.hostname,
                undefined,
                `HTTP ${response.status} Cloudflare challenge HTML`,
                response.headers.get('retry-after'),
              );
              return {
                ok: false,
                reasonCode: 'UPSTREAM_HTTP_ERROR',
                detail: `외부 원천 HTTP ${response.status} 위장 Cloudflare 챌린지 본문이 감지되어 호스트 서킷브레이커를 작동했습니다.`,
              };
            }
          } else {
            await cancelBody();
          }
          return {
            ok: false,
            reasonCode: 'CONTENT_TYPE_MISMATCH',
            httpStatus: response.status,
            detail: '외부 응답 Content-Type이 기대 형식과 일치하지 않습니다.',
          };
        }

        if (!response.body) {
          return {
            ok: true,
            status: response.status,
            contentType,
            bodyText: '',
            byteLength: 0,
          };
        }

        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;

        for (;;) {
          if (controller.signal.aborted) {
            await reader.cancel().catch(() => {});
            return {
              ok: false,
              reasonCode: timedOut ? 'UPSTREAM_TIMEOUT' : 'SERVICE_CLOSED',
              detail: timedOut
                ? '외부 원천 응답 수신 시간이 초과되었습니다.'
                : '서비스 종료로 스트림 수신을 중단했습니다.',
            };
          }
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            totalBytes += value.byteLength;
            if (totalBytes > this.maxStreamBytes) {
              await reader.cancel().catch(() => {});
              return {
                ok: false,
                reasonCode: 'UPSTREAM_PAYLOAD_TOO_LARGE',
                detail: '외부 응답 압축 해제 크기가 허용 상한(1 MiB)을 초과했습니다.',
              };
            }
            chunks.push(value);
          }
        }

        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (options.expectedContentType === 'html' && CLOUDFLARE_CHALLENGE_EXPLICIT_BODY_RE.test(bodyText)) {
          this.tripHostCircuitBreaker(
            parsedReqUrl.hostname,
            undefined,
            `HTTP ${response.status} Cloudflare challenge HTML`,
            response.headers.get('retry-after'),
          );
          return {
            ok: false,
            reasonCode: 'UPSTREAM_HTTP_ERROR',
            detail: `외부 원천 HTTP ${response.status} 위장 Cloudflare 챌린지 본문이 감지되어 호스트 서킷브레이커를 작동했습니다.`,
          };
        }

          return {
            ok: true,
            status: response.status,
            contentType,
            bodyText,
            byteLength: totalBytes,
          };
          }
        } catch {
          if (timedOut) {
            return {
              ok: false,
              reasonCode: 'UPSTREAM_TIMEOUT',
              detail: '외부 원천 요청이 제한 시간(10초)을 초과했습니다.',
            };
          }
          if (this.closed) {
            return {
              ok: false,
              reasonCode: 'SERVICE_CLOSED',
              detail: '서비스 종료로 외부 요청이 취소되었습니다.',
            };
          }
          return {
            ok: false,
            reasonCode: 'UPSTREAM_NETWORK_ERROR',
            detail: '외부 원천 통신 실패 또는 리다이렉트 차단 오류가 발생했습니다.',
          };
        } finally {
          clearTimeout(timer);
          this.activeAborts.delete(controller);
        }

        // 요청 타임아웃 타이머·AbortController를 먼저 정리한 뒤 백오프 대기를 수행하고, 복귀 직후 종료 여부를 재검사한다.
        if (!this.canWriteStore()) {
          return {
            ok: false,
            reasonCode: 'SERVICE_CLOSED',
            detail: '서비스 종료 중으로 외부 수집을 중단했습니다.',
          };
        }
        if (retryBackoffMs !== null && retryBackoffMs > 0) {
          await this.interruptibleSleep(retryBackoffMs);
        }
        if (!this.canWriteStore()) {
          return {
            ok: false,
            reasonCode: 'SERVICE_CLOSED',
            detail: '서비스 종료 중으로 외부 수집을 중단했습니다.',
          };
        }
      }
    });
  }

  private async resolveKodexFidFromProductApi(
    etfCode: string,
    expectedIsin: string | undefined,
    nowIso: string,
  ): Promise<
    | { ok: true; fId: string; fNm: string | null }
    | { ok: false; reasonCode: string; detail: string }
  > {
    const url = `${KODEX_ORIGIN}${KODEX_PRODUCT_LIST_PATH}?srchVal=${encodeURIComponent(etfCode)}`;
    const res = await this.fetchSafeUpstream(url, {
      method: 'GET',
      expectedContentType: 'json',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      return { ok: false, reasonCode: res.reasonCode, detail: res.detail };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.bodyText);
    } catch {
      return {
        ok: false,
        reasonCode: 'INVALID_JSON_PAYLOAD',
        detail: 'KODEX 상품 목록 응답 JSON 파싱에 실패했습니다.',
      };
    }

    const list: unknown[] | null = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { productList?: unknown }).productList)
        ? ((parsed as { productList: unknown[] }).productList)
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { list?: unknown }).list)
          ? ((parsed as { list: unknown[] }).list)
          : null;

    if (!list) {
      return {
        ok: false,
        reasonCode: 'SCHEMA_MISMATCH',
        detail: 'KODEX 상품 목록 배열 구조가 일치하지 않습니다.',
      };
    }

    const exactMatches: Array<{ fId: string; fNm: string | null }> = [];
    for (const rawItem of list) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const itemTicker = normalizePdfText(
        String(item.stkTicker ?? item.code ?? item.pdCd ?? ''),
      );
      if (itemTicker !== etfCode) continue;

      const rawItemIsin = item.isin ?? item.isinCd ?? item.ksdFund;
      if (
        typeof rawItemIsin === 'string' &&
        rawItemIsin.trim() !== '' &&
        expectedIsin &&
        TIGER_KR7_ISIN_REGEX.test(expectedIsin) &&
        normalizePdfText(rawItemIsin) !== expectedIsin
      ) {
        return {
          ok: false,
          reasonCode: 'SOURCE_BINDING_MISMATCH',
          detail: 'KODEX 상품 목록의 ISIN이 종목 마스터 ISIN과 일치하지 않습니다.',
        };
      }

      const rawFid = normalizePdfText(String(item.fId ?? ''));
      if (!KODEX_FID_REGEX.test(rawFid)) {
        return {
          ok: false,
          reasonCode: 'INVALID_KODEX_FID',
          detail: 'KODEX fId가 허용 정규식 규격을 위반했습니다.',
        };
      }
      const fNm = typeof item.fNm === 'string' ? normalizePdfText(item.fNm) : null;
      if (!exactMatches.some((m) => m.fId === rawFid)) {
        exactMatches.push({ fId: rawFid, fNm });
      }
    }

    if (exactMatches.length === 0) {
      return {
        ok: false,
        reasonCode: 'KODEX_FID_NOT_FOUND',
        detail: 'KODEX 상품 목록에서 일치하는 티커를 찾지 못했습니다.',
      };
    }
    if (exactMatches.length > 1) {
      return {
        ok: false,
        reasonCode: 'KODEX_FID_AMBIGUOUS',
        detail: 'KODEX 상품 목록에서 복수의 상이한 fId가 반환되어 거부합니다.',
      };
    }

    const matched = exactMatches[0];
    if (this.canWriteStore()) {
      this.store.saveEtfSourceMapping({
        etfCode,
        sourceKind: 'kodex_api',
        externalId: matched.fId,
        isin: expectedIsin && TIGER_KR7_ISIN_REGEX.test(expectedIsin) ? expectedIsin : null,
        etfName: matched.fNm,
        nowIso,
      });
    }
    return { ok: true, fId: matched.fId, fNm: matched.fNm };
  }

  private async fetchSingleKodexPdfQuery(params: {
    etfCode: string;
    expectedIsin: string | undefined;
    fId: string;
    queryYmd: string;
  }): Promise<
    | { kind: 'rows'; asOfDate: string; rows: RawEtfPdfRow[] }
    | { kind: 'empty_unpublished' }
    | { kind: 'binding_or_404_error'; reasonCode: string; detail: string }
    | { kind: 'error'; reasonCode: string; detail: string }
  > {
    if (!KODEX_FID_REGEX.test(params.fId)) {
      return {
        kind: 'binding_or_404_error',
        reasonCode: 'INVALID_KODEX_FID',
        detail: 'KODEX fId 형식이 유효하지 않습니다.',
      };
    }
    if (!/^\d{8}$/.test(params.queryYmd)) {
      return {
        kind: 'error',
        reasonCode: 'INVALID_AS_OF_DATE',
        detail: '조회 기준일 형식이 올바르지 않습니다.',
      };
    }

    const url = `${KODEX_ORIGIN}${KODEX_PRODUCT_PDF_PREFIX}${params.fId}.do?gijunYMD=${params.queryYmd}`;
    const res = await this.fetchSafeUpstream(url, {
      method: 'GET',
      expectedContentType: 'json',
      headers: { Accept: 'application/json' },
    });

    if (!res.ok) {
      if (res.reasonCode === 'UPSTREAM_HTTP_404') {
        return { kind: 'binding_or_404_error', reasonCode: res.reasonCode, detail: res.detail };
      }
      return { kind: 'error', reasonCode: res.reasonCode, detail: res.detail };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.bodyText);
    } catch {
      return {
        kind: 'error',
        reasonCode: 'INVALID_JSON_PAYLOAD',
        detail: 'KODEX PDF 응답 JSON 파싱에 실패했습니다.',
      };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        kind: 'error',
        reasonCode: 'SCHEMA_MISMATCH',
        detail: 'KODEX PDF 응답 최상위 객체 형식이 올바르지 않습니다.',
      };
    }

    const root = parsed as Record<string, unknown>;
    const pdfObj =
      root.pdf && typeof root.pdf === 'object' && !Array.isArray(root.pdf)
        ? (root.pdf as Record<string, unknown>)
        : null;
    const infoObj =
      root.info && typeof root.info === 'object' && !Array.isArray(root.info)
        ? (root.info as Record<string, unknown>)
        : root.product && typeof root.product === 'object' && !Array.isArray(root.product)
          ? (root.product as Record<string, unknown>)
          : null;

    // 응답 본문 내 티커 · ISIN · fId 결속 재검증 (불일치 시 즉시 거부 및 캐시 무효화)
    const candidateTickers = [
      root.stkTicker,
      root.etfCode,
      pdfObj?.stkTicker,
      pdfObj?.etfCode,
      infoObj?.stkTicker,
      infoObj?.etfCode,
    ];
    for (const t of candidateTickers) {
      if (typeof t === 'string' && t.trim() !== '' && normalizePdfText(t) !== params.etfCode) {
        return {
          kind: 'binding_or_404_error',
          reasonCode: 'SOURCE_BINDING_MISMATCH',
          detail: 'KODEX PDF 응답 본문 티커가 요청 종목코드와 일치하지 않습니다.',
        };
      }
    }

    const candidateIsins = [
      root.isin,
      root.isinCd,
      root.ksdFund,
      pdfObj?.isin,
      pdfObj?.isinCd,
      pdfObj?.ksdFund,
      infoObj?.isin,
      infoObj?.isinCd,
    ];
    for (const rawIsin of candidateIsins) {
      if (
        typeof rawIsin === 'string' &&
        rawIsin.trim() !== '' &&
        params.expectedIsin &&
        TIGER_KR7_ISIN_REGEX.test(params.expectedIsin) &&
        normalizePdfText(rawIsin) !== params.expectedIsin
      ) {
        return {
          kind: 'binding_or_404_error',
          reasonCode: 'SOURCE_BINDING_MISMATCH',
          detail: 'KODEX PDF 응답 본문 ISIN이 요청 ISIN과 일치하지 않습니다.',
        };
      }
    }

    const candidateFids = [root.fId, pdfObj?.fId, infoObj?.fId];
    for (const rawFid of candidateFids) {
      if (typeof rawFid === 'string' && rawFid.trim() !== '' && normalizePdfText(rawFid) !== params.fId) {
        return {
          kind: 'binding_or_404_error',
          reasonCode: 'SOURCE_BINDING_MISMATCH',
          detail: 'KODEX PDF 응답 본문 fId가 요청 fId와 일치하지 않습니다.',
        };
      }
    }

    const rawList = Array.isArray(pdfObj?.list)
      ? (pdfObj.list as unknown[])
      : Array.isArray(root.list)
        ? (root.list as unknown[])
        : Array.isArray(root.pdfList)
          ? (root.pdfList as unknown[])
          : null;

    if (!rawList) {
      return {
        kind: 'error',
        reasonCode: 'SCHEMA_MISMATCH',
        detail: 'KODEX PDF 구성종목 배열(pdf.list)이 누락되었습니다.',
      };
    }

    if (rawList.length === 0) {
      return { kind: 'empty_unpublished' };
    }

    const rawAsOf = String(
      root.gijunYMD ?? pdfObj?.gijunYMD ?? root.stdDt ?? pdfObj?.stdDt ?? '',
    );
    if (!normalizePdfText(rawAsOf)) {
      return { kind: 'empty_unpublished' };
    }

    const rows: RawEtfPdfRow[] = [];
    for (const rawRow of rawList) {
      if (!rawRow || typeof rawRow !== 'object') {
        return {
          kind: 'error',
          reasonCode: 'SCHEMA_MISMATCH',
          detail: 'KODEX PDF 구성 행이 객체 형식이 아닙니다.',
        };
      }
      const item = rawRow as Record<string, unknown>;
      if (typeof item.fId === 'string' && item.fId.trim() !== '' && normalizePdfText(item.fId) !== params.fId) {
        return {
          kind: 'binding_or_404_error',
          reasonCode: 'SOURCE_BINDING_MISMATCH',
          detail: 'KODEX PDF 구성 행의 fId가 요청 fId와 일치하지 않습니다.',
        };
      }
      rows.push({
        rawCode: String(item.itmNo ?? item.code ?? item.stkTicker ?? ''),
        name: String(item.secNm ?? item.itmNm ?? item.korNm ?? item.name ?? ''),
        shares: parseOptionalPdfNumber(item.applyQ ?? item.cuQty ?? item.qty ?? item.shares),
        evalAmount: parseOptionalPdfNumber(item.evalA ?? item.evalAmt ?? item.valAmt),
        reportedRatio: parseOptionalPdfNumber(
          item.ratio ?? item.valRate ?? item.compRatio ?? item.weight,
        ),
      });
    }

    return { kind: 'rows', asOfDate: rawAsOf, rows };
  }

  private parseTigerMetaPayload(
    bodyText: string,
    expectedIsin: string,
    expectedEtfCode: string,
  ):
    | {
        readonly kind: 'ok';
        readonly asOfDate: string;
        readonly pdfBaseDate: string | null;
        readonly fixDate: string | null;
        readonly totCnt: number;
      }
    | { readonly kind: 'empty_unpublished' }
    | { readonly kind: 'binding_error'; readonly reasonCode: string; readonly detail: string }
    | { readonly kind: 'error'; readonly reasonCode: string; readonly detail: string } {
    let parsedMeta: unknown;
    try {
      parsedMeta = JSON.parse(bodyText);
    } catch {
      return {
        kind: 'error',
        reasonCode: 'INVALID_JSON_PAYLOAD',
        detail: 'TIGER PDF 메타 응답 JSON 파싱에 실패했습니다.',
      };
    }

    const rtnData =
      parsedMeta &&
      typeof parsedMeta === 'object' &&
      !Array.isArray(parsedMeta) &&
      (parsedMeta as { rtnData?: unknown }).rtnData &&
      typeof (parsedMeta as { rtnData?: unknown }).rtnData === 'object'
        ? ((parsedMeta as { rtnData: Record<string, unknown> }).rtnData)
        : parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)
          ? (parsedMeta as Record<string, unknown>)
          : null;

    if (!rtnData) {
      return {
        kind: 'error',
        reasonCode: 'SCHEMA_MISMATCH',
        detail: 'TIGER PDF 메타 객체(rtnData)가 누락되었습니다.',
      };
    }

    const echoedIsin = normalizePdfText(String(rtnData.ksdFund ?? rtnData.isin ?? ''));
    if (echoedIsin !== expectedIsin) {
      return {
        kind: 'binding_error',
        reasonCode: 'SOURCE_BINDING_MISMATCH',
        detail: 'TIGER 응답의 ksdFund(ISIN)가 요청 ISIN과 일치하지 않습니다.',
      };
    }

    const echoedTicker = rtnData.ticker ?? rtnData.etfCode ?? rtnData.jongCd;
    if (
      typeof echoedTicker === 'string' &&
      echoedTicker.trim() !== '' &&
      normalizePdfText(echoedTicker) !== expectedEtfCode
    ) {
      return {
        kind: 'binding_error',
        reasonCode: 'SOURCE_BINDING_MISMATCH',
        detail: 'TIGER 응답의 종목코드가 요청 ETF 코드와 일치하지 않습니다.',
      };
    }

    const totCnt = parseStrictNonNegativeInt(rtnData.totCnt);
    const paginationInfo =
      rtnData.paginationInfo && typeof rtnData.paginationInfo === 'object'
        ? (rtnData.paginationInfo as Record<string, unknown>)
        : null;
    const pageTotalRecordCount =
      paginationInfo?.totalRecordCount !== undefined
        ? parseStrictNonNegativeInt(paginationInfo.totalRecordCount)
        : totCnt;
    const totalPageCount =
      paginationInfo?.totalPageCount !== undefined
        ? parseStrictNonNegativeInt(paginationInfo.totalPageCount)
        : null;

    if (totCnt === null || pageTotalRecordCount === null || totCnt !== pageTotalRecordCount) {
      return {
        kind: 'error',
        reasonCode: 'TOTAL_COUNT_MISMATCH',
        detail: 'TIGER 응답 총건수(totCnt/totalRecordCount)가 누락되었거나 상호 불일치합니다.',
      };
    }

    if (totCnt === 0) {
      return { kind: 'empty_unpublished' };
    }

    if (totCnt >= TIGER_LIST_CNT || (totalPageCount !== null && totalPageCount > 1)) {
      return {
        kind: 'error',
        reasonCode: 'TRUNCATED_RESPONSE',
        detail: `TIGER 구성종목 총건수(${totCnt})가 단일 페이지 상한(${TIGER_LIST_CNT}) 이상이어서 절삭 의심으로 거부합니다.`,
      };
    }

    const rawPdfBaseDate = normalizePdfText(String(rtnData.pdfBaseDate ?? ''));
    const normalizedPdfBaseDate = rawPdfBaseDate ? normalizeEtfAsOfDate(rawPdfBaseDate) : null;
    const rawFixDate = normalizePdfText(String(rtnData.fixDate ?? ''));
    const normalizedFixDate = rawFixDate ? normalizeEtfAsOfDate(rawFixDate) : null;

    if (!rawPdfBaseDate && !rawFixDate) {
      return { kind: 'empty_unpublished' };
    }
    if (rawPdfBaseDate && !normalizedPdfBaseDate && normalizedFixDate) {
      this.onWarn?.({ code: 'TIGER_MALFORMED_PDF_BASE_DATE_FALLBACK', etfCode: expectedEtfCode, detail: 'TIGER pdfBaseDate 비정상 → fixDate 폴백' });
    }
    const asOfDate = normalizedPdfBaseDate ?? normalizedFixDate;
    if (!asOfDate) {
      return {
        kind: 'error',
        reasonCode: 'INVALID_AS_OF_DATE',
        detail: 'TIGER 메타 응답의 기준일(pdfBaseDate/fixDate) 형식이 유효하지 않습니다.',
      };
    }

    return {
      kind: 'ok',
      asOfDate,
      pdfBaseDate: normalizedPdfBaseDate,
      fixDate: normalizedFixDate,
      totCnt,
    };
  }

  private async fetchSingleTigerPdfQuery(params: {
    etfCode: string;
    isin: string;
    queryYmd: string;
  }): Promise<
    | { kind: 'rows'; asOfDate: string; rows: RawEtfPdfRow[] }
    | { kind: 'empty_unpublished' }
    | { kind: 'binding_error'; reasonCode: string; detail: string }
    | { kind: 'error'; reasonCode: string; detail: string }
  > {
    if (!TIGER_KR7_ISIN_REGEX.test(params.isin)) {
      return {
        kind: 'error',
        reasonCode: 'MISSING_OR_INVALID_KR7_ISIN',
        detail: 'TIGER 조회에 유효한 KR7 ISIN이 필요합니다.',
      };
    }

    const initialFormBody = new URLSearchParams({
      ksdFund: params.isin,
      fixDate: params.queryYmd,
      pageIndex: '1',
      listCnt: String(TIGER_LIST_CNT),
    }).toString();

    const url = `${TIGER_ORIGIN}${TIGER_PDF_AJAX_PATH}`;
    const metaRes = await this.fetchSafeUpstream(url, {
      method: 'POST',
      expectedContentType: 'json',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: initialFormBody,
    });

    if (!metaRes.ok) {
      return { kind: 'error', reasonCode: metaRes.reasonCode, detail: metaRes.detail };
    }

    const metaParsed = this.parseTigerMetaPayload(
      metaRes.bodyText,
      params.isin,
      params.etfCode,
    );
    if (metaParsed.kind !== 'ok') {
      return metaParsed;
    }

    const metaAsOfDate = metaParsed.asOfDate;
    const pinnedQueryDate = metaParsed.pdfBaseDate ?? metaAsOfDate;
    const totCnt = metaParsed.totCnt;

    // 메타 응답에서 확정된 pdfBaseDate(부재·비정상 시 fixDate 폴백)로 2차 HTML 및 3차 확인 요청 파라미터를 동일 고정한다.
    const pinnedFormBody = new URLSearchParams({
      ksdFund: params.isin,
      fixDate: pinnedQueryDate,
      pageIndex: '1',
      listCnt: String(TIGER_LIST_CNT),
    }).toString();

    const htmlRes = await this.fetchSafeUpstream(url, {
      method: 'POST',
      expectedContentType: 'html',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'text/html',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: pinnedFormBody,
    });

    if (!htmlRes.ok) {
      return { kind: 'error', reasonCode: htmlRes.reasonCode, detail: htmlRes.detail };
    }

    const html = htmlRes.bodyText;
    const htmlDateAttrMatches: Array<{ readonly field: string; readonly value: string }> = [
      ...[
        ...html.matchAll(
          /\bdata-(fix-date|base-date|pdf-base-date|std-dt|as-of-date)=["']([^"']+)["']/gi,
        ),
      ].map((m) => ({ field: (m[1] ?? '').toLowerCase(), value: m[2] ?? '' })),
      ...[
        ...html.matchAll(
          /<input\b[^>]*\bname=["'](fixDate|pdfBaseDate|stdDt|gijunYMD)["'][^>]*\bvalue=["']([^"']+)["'][^>]*>/gi,
        ),
      ].map((m) => ({ field: (m[1] ?? '').toLowerCase(), value: m[2] ?? '' })),
      ...[
        ...html.matchAll(
          /<input\b[^>]*\bvalue=["']([^"']+)["'][^>]*\bname=["'](fixDate|pdfBaseDate|stdDt|gijunYMD)["'][^>]*>/gi,
        ),
      ].map((m) => ({ field: (m[2] ?? '').toLowerCase(), value: m[1] ?? '' })),
    ];
    for (const dm of htmlDateAttrMatches) {
      const markerVal = normalizePdfText(dm.value);
      if (!markerVal) continue;
      const normalizedHtmlDate = normalizeEtfAsOfDate(markerVal);
      const isFixDateMarker = dm.field === 'fix-date' || dm.field === 'fixdate';
      const isPdfBaseDateMarker = dm.field === 'pdf-base-date' || dm.field === 'pdfbasedate';
      const matchesExpected =
        normalizedHtmlDate !== null &&
        (isPdfBaseDateMarker
          ? normalizedHtmlDate === (metaParsed.pdfBaseDate ?? metaAsOfDate)
          : isFixDateMarker
            ? normalizedHtmlDate === metaAsOfDate ||
              (metaParsed.fixDate !== null && normalizedHtmlDate === metaParsed.fixDate)
            : normalizedHtmlDate === metaAsOfDate);
      if (!matchesExpected) {
        return {
          kind: 'error',
          reasonCode: 'TIGER_SNAPSHOT_DRIFT',
          detail: `TIGER HTML 본문 기준일(${markerVal})이 메타 기준일(${metaAsOfDate})과 일치하지 않습니다.`,
        };
      }
    }

    const trMatches = [...html.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)];
    if (trMatches.length === 0) {
      return {
        kind: 'error',
        reasonCode: 'TRUNCATED_RESPONSE',
        detail: 'TIGER 메타 총건수와 HTML 행 수(0건)가 불일치합니다.',
      };
    }

    const rows: RawEtfPdfRow[] = [];
    for (const match of trMatches) {
      const attrs = match[1] ?? '';
      const inner = match[2] ?? '';

      const attrIsin = attrs.match(/\bdata-(?:ksd-fund|isin)=["']([^"']+)["']/i)?.[1];
      if (attrIsin && normalizePdfText(attrIsin) !== params.isin) {
        return {
          kind: 'binding_error',
          reasonCode: 'SOURCE_BINDING_MISMATCH',
          detail: 'TIGER HTML 행의 ISIN 속성이 요청 ISIN과 일치하지 않습니다.',
        };
      }
      const attrTicker = attrs.match(/\bdata-(?:ticker|code)=["']([^"']+)["']/i)?.[1];
      if (attrTicker && normalizePdfText(attrTicker) !== params.etfCode) {
        return {
          kind: 'binding_error',
          reasonCode: 'SOURCE_BINDING_MISMATCH',
          detail: 'TIGER HTML 행의 티커 속성이 요청 ETF 코드와 일치하지 않습니다.',
        };
      }

      const rowTotAttr = attrs.match(/\bdata-tot-cnt=["']([^"']+)["']/i)?.[1];
      if (rowTotAttr !== undefined) {
        const parsedRowTot = parseStrictNonNegativeInt(rowTotAttr);
        if (parsedRowTot === null || parsedRowTot !== totCnt) {
          return {
            kind: 'error',
            reasonCode: 'TOTAL_COUNT_MISMATCH',
            detail: 'TIGER HTML data-tot-cnt 속성과 메타 총건수가 일치하지 않습니다.',
          };
        }
      }

      const tdValues = [...inner.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((td) =>
        normalizePdfText(decodeBasicHtmlEntities(td[1].replace(/<[^>]+>/g, ' '))),
      );

      if (tdValues.length < 5) {
        return {
          kind: 'error',
          reasonCode: 'MALFORMED_HTML_TABLE',
          detail: 'TIGER HTML 구성종목 행의 컬럼 수가 5개 미만입니다.',
        };
      }

      rows.push({
        rawCode: tdValues[0],
        name: tdValues[1],
        shares: parseOptionalPdfNumber(tdValues[2]),
        evalAmount: parseOptionalPdfNumber(tdValues[3]),
        reportedRatio: parseOptionalPdfNumber(tdValues[4]),
      });
    }

    if (rows.length >= TIGER_LIST_CNT || rows.length !== totCnt) {
      return {
        kind: 'error',
        reasonCode: 'TRUNCATED_RESPONSE',
        detail: `TIGER 반환 행 수(${rows.length})가 총건수(${totCnt})와 다르거나 상한(${TIGER_LIST_CNT}) 이상입니다.`,
      };
    }

    // 3차 사후 메타 재확인(ABA 결속 검증): 동일 고정 날짜(pdfBaseDate 우선, 누락·비정상 시 fixDate 폴백)로 재조회해
    // (pdfBaseDate, fixDate, totCnt) 3중 일치를 검증하며 불일치 시 TIGER_SNAPSHOT_DRIFT로 거부한다.
    const confirmMetaRes = await this.fetchSafeUpstream(url, {
      method: 'POST',
      expectedContentType: 'json',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: pinnedFormBody,
    });
    if (!confirmMetaRes.ok) {
      return {
        kind: 'error',
        reasonCode: confirmMetaRes.reasonCode,
        detail: confirmMetaRes.detail,
      };
    }
    const confirmParsed = this.parseTigerMetaPayload(
      confirmMetaRes.bodyText,
      params.isin,
      params.etfCode,
    );
    if (confirmParsed.kind === 'binding_error') {
      return confirmParsed;
    }
    if (
      confirmParsed.kind !== 'ok' ||
      confirmParsed.asOfDate !== metaParsed.asOfDate ||
      confirmParsed.pdfBaseDate !== metaParsed.pdfBaseDate ||
      confirmParsed.fixDate !== metaParsed.fixDate ||
      confirmParsed.totCnt !== totCnt
    ) {
      return {
        kind: 'error',
        reasonCode: 'TIGER_SNAPSHOT_DRIFT',
        detail:
          'TIGER 메타·본문 수신 사이 기준일(pdfBaseDate/fixDate) 또는 총건수(totCnt) 변동이 감지되어 거부합니다.',
      };
    }

    return {
      kind: 'rows',
      asOfDate: metaAsOfDate,
      rows,
    };
  }

  private recordRejectedIfWritable(params: {
    etfCode: string;
    asOfDate: string;
    sourceKind: EtfPdfAdapterSourceKind;
    reasonCode: string;
    detail: string;
    syncRunId: string;
    fetchedAt: string;
    usedPrevTradingDayFallback: boolean;
    excludedZeroRowCount?: number;
    equityWeight?: number;
    cashWeight?: number;
    nonEquityWeight?: number;
    totalEvalAmount?: number | null;
    reportedRatioSum?: number | null;
  }): EtfPdfSymbolSyncOutcome {
    const safeMessage = redactSensitive(
      `${params.reasonCode}: ${params.detail}`,
      [],
      process.env,
      160,
    );
    if (!this.canWriteStore()) {
      return {
        code: params.etfCode,
        sourceKind: params.sourceKind,
        outcome: 'rejected',
        asOfDate: params.asOfDate,
        snapshotId: null,
        constituentCount: 0,
        equityWeight: params.equityWeight ?? 0,
        cashWeight: params.cashWeight ?? 0,
        nonEquityWeight: params.nonEquityWeight ?? 0,
        usedPrevTradingDayFallback: params.usedPrevTradingDayFallback,
        reasonCode: params.reasonCode,
        message: safeMessage,
      };
    }
    const saved = this.store.saveEtfConstituentSnapshot({
      status: 'rejected',
      etfCode: params.etfCode,
      asOfDate: params.asOfDate,
      sourceKind: params.sourceKind,
      excludedZeroRowCount: params.excludedZeroRowCount,
      equityWeight: params.equityWeight,
      cashWeight: params.cashWeight,
      nonEquityWeight: params.nonEquityWeight,
      totalEvalAmount: params.totalEvalAmount,
      reportedRatioSum: params.reportedRatioSum,
      payloadSha256: computeRejectedPayloadSha256(
        params.etfCode,
        params.asOfDate,
        params.sourceKind,
        params.reasonCode,
        params.fetchedAt,
      ),
      rejectReason: safeMessage,
      syncRunId: params.syncRunId,
      fetchedAt: params.fetchedAt,
    });
    return {
      code: params.etfCode,
      sourceKind: params.sourceKind,
      outcome: 'rejected',
      action: saved.action,
      asOfDate: saved.snapshot.asOfDate,
      snapshotId: saved.snapshot.id,
      constituentCount: 0,
      equityWeight: saved.snapshot.equityWeight,
      cashWeight: saved.snapshot.cashWeight,
      nonEquityWeight: saved.snapshot.nonEquityWeight,
      usedPrevTradingDayFallback: params.usedPrevTradingDayFallback,
      reasonCode: params.reasonCode,
      message: safeMessage,
    };
  }

  private async syncSingleSymbol(params: {
    etfCode: string;
    targetDateCompact: string;
    syncRunId: string;
    masterMap: ReadonlyMap<string, MasterInstrument>;
    seedEtfNames: ReadonlyMap<string, string>;
    knownEtfCodes: ReadonlySet<string>;
    knownStockCodes: ReadonlySet<string>;
  }): Promise<EtfPdfSymbolSyncOutcome> {
    const {
      etfCode,
      targetDateCompact,
      syncRunId,
      masterMap,
      seedEtfNames,
      knownEtfCodes,
      knownStockCodes,
    } = params;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const masterRow = masterMap.get(etfCode);
    if (masterRow && masterRow.kind !== 'etf') {
      return {
        code: etfCode,
        sourceKind: null,
        outcome: 'unsupported',
        asOfDate: null,
        snapshotId: null,
        constituentCount: 0,
        equityWeight: 0,
        cashWeight: 0,
        nonEquityWeight: 0,
        usedPrevTradingDayFallback: false,
        reasonCode: 'NOT_AN_ETF',
        message: '종목 마스터 기준 ETF가 아닌 일반 종목입니다.',
      };
    }

    const adapterKind = detectSupportedEtfAdapterSource(masterRow, seedEtfNames.get(etfCode));
    if (!adapterKind) {
      return {
        code: etfCode,
        sourceKind: null,
        outcome: 'unsupported',
        asOfDate: null,
        snapshotId: null,
        constituentCount: 0,
        equityWeight: 0,
        cashWeight: 0,
        nonEquityWeight: 0,
        usedPrevTradingDayFallback: false,
        reasonCode: 'UNSUPPORTED_ISSUER',
        message: '공식 PDF 수집 어댑터 미지원 운용사 ETF입니다(Fail-Closed 유지).',
      };
    }

    if (adapterKind === 'tiger_ajax') {
      if (!masterRow || !TIGER_KR7_ISIN_REGEX.test(masterRow.isin)) {
        if (this.canWriteStore()) {
          this.store.deleteEtfSourceMapping(etfCode, 'tiger_ajax');
        }
        return {
          code: etfCode,
          sourceKind: 'tiger_ajax',
          outcome: 'unsupported',
          asOfDate: null,
          snapshotId: null,
          constituentCount: 0,
          equityWeight: 0,
          cashWeight: 0,
          nonEquityWeight: 0,
          usedPrevTradingDayFallback: false,
          reasonCode: 'MISSING_OR_INVALID_KR7_ISIN',
          message: '종목 마스터에 유효한 KR7 ISIN이 없어 추측 매핑 없이 미지원 처리합니다.',
        };
      }
      if (this.canWriteStore()) {
        this.store.saveEtfSourceMapping({
          etfCode,
          sourceKind: 'tiger_ajax',
          externalId: masterRow.isin,
          isin: masterRow.isin,
          etfName: masterRow.name,
          nowIso,
        });
      }
    }

    // KODEX 연속 ETF 종목 간 최소 페이싱 보장 후 fId 준비(캐시 우선 → 부재/무효 시 product.do?srchVal=단일 조회)
    let kodexFid: string | null = null;
    let kodexFidFromCache = false;
    if (adapterKind === 'kodex_api') {
      const { waitMs, requiredGapMs } = this.computeKodexInterSymbolWaitMs();
      if (waitMs > 0) {
        await this.interruptibleSleep(waitMs);
        if (!this.canWriteStore()) {
          return this.recordRejectedIfWritable({
            etfCode,
            asOfDate: targetDateCompact,
            sourceKind: 'kodex_api',
            reasonCode: 'SERVICE_CLOSED',
            detail: '서비스 종료 중으로 외부 수집을 중단했습니다.',
            syncRunId,
            fetchedAt: nowIso,
            usedPrevTradingDayFallback: false,
          });
        }
        if (requiredGapMs >= this.hostPacingMs) {
          this.lastHostFetchCompletedAtMs.delete('www.samsungfund.com');
        }
      }
      const cached = this.store.getEtfSourceMapping(etfCode, 'kodex_api');
      if (cached && KODEX_FID_REGEX.test(cached.externalId)) {
        kodexFid = cached.externalId;
        kodexFidFromCache = true;
      } else {
        if (cached && this.canWriteStore()) {
          this.store.deleteEtfSourceMapping(etfCode, 'kodex_api');
        }
        const resolved = await this.resolveKodexFidFromProductApi(
          etfCode,
          masterRow?.isin,
          nowIso,
        );
        if (!resolved.ok) {
          return this.recordRejectedIfWritable({
            etfCode,
            asOfDate: targetDateCompact,
            sourceKind: 'kodex_api',
            reasonCode: resolved.reasonCode,
            detail: resolved.detail,
            syncRunId,
            fetchedAt: nowIso,
            usedPrevTradingDayFallback: false,
          });
        }
        kodexFid = resolved.fId;
      }
    }

    const executeAdapterForDate = async (
      queryYmd: string,
    ): Promise<
      | { kind: 'rows'; asOfDate: string; rows: RawEtfPdfRow[] }
      | { kind: 'empty_unpublished' }
      | { kind: 'error'; reasonCode: string; detail: string }
    > => {
      if (adapterKind === 'kodex_api') {
        let attempt = await this.fetchSingleKodexPdfQuery({
          etfCode,
          expectedIsin: masterRow?.isin,
          fId: kodexFid!,
          queryYmd,
        });
        if (attempt.kind === 'binding_or_404_error') {
          if (this.canWriteStore()) {
            this.store.deleteEtfSourceMapping(etfCode, 'kodex_api');
          }
          if (kodexFidFromCache) {
            kodexFidFromCache = false;
            const prevFid = kodexFid;
            const reResolved = await this.resolveKodexFidFromProductApi(
              etfCode,
              masterRow?.isin,
              nowIso,
            );
            if (reResolved.ok && reResolved.fId !== prevFid) {
              kodexFid = reResolved.fId;
              attempt = await this.fetchSingleKodexPdfQuery({
                etfCode,
                expectedIsin: masterRow?.isin,
                fId: kodexFid,
                queryYmd,
              });
              if (attempt.kind === 'binding_or_404_error') {
                if (this.canWriteStore()) {
                  this.store.deleteEtfSourceMapping(etfCode, 'kodex_api');
                }
                return {
                  kind: 'error',
                  reasonCode: attempt.reasonCode,
                  detail: attempt.detail,
                };
              }
              return attempt;
            }
            // 재조회한 fId가 기존 실패/불일치 fId와 동일한 경우 재저장된 캐시를 즉시 재무효화한다.
            if (this.canWriteStore()) {
              this.store.deleteEtfSourceMapping(etfCode, 'kodex_api');
            }
          }
          return {
            kind: 'error',
            reasonCode: attempt.reasonCode,
            detail: attempt.detail,
          };
        }
        return attempt;
      }

      let tigerRes = await this.fetchSingleTigerPdfQuery({
        etfCode,
        isin: masterRow!.isin,
        queryYmd,
      });
      for (
        let driftRetry = 0;
        tigerRes.kind === 'error' &&
        tigerRes.reasonCode === 'TIGER_SNAPSHOT_DRIFT' &&
        driftRetry < this.tigerDriftMaxRetries &&
        this.canWriteStore();
        driftRetry += 1
      ) {
        const baseDelay = this.tigerDriftRetryBaseDelayMs * (driftRetry + 1);
        const jitter = this.computeBoundedJitter(this.tigerDriftRetryJitterMs);
        const waitMs = baseDelay + jitter;
        if (waitMs > 0) {
          await this.interruptibleSleep(waitMs);
        }
        if (!this.canWriteStore()) {
          return {
            kind: 'error',
            reasonCode: 'SERVICE_CLOSED',
            detail: '서비스 종료 중으로 외부 수집을 중단했습니다.',
          };
        }
        tigerRes = await this.fetchSingleTigerPdfQuery({
          etfCode,
          isin: masterRow!.isin,
          queryYmd,
        });
      }
      if (tigerRes.kind === 'binding_error') {
        if (this.canWriteStore()) {
          this.store.deleteEtfSourceMapping(etfCode, 'tiger_ajax');
        }
        return {
          kind: 'error',
          reasonCode: tigerRes.reasonCode,
          detail: tigerRes.detail,
        };
      }
      return tigerRes;
    };

    // 1차 조회(당일 targetDateCompact) → 미공시·빈 응답 시 직전 KRX 거래일(prevTradingDay) 1회 폴백 조회
    let usedPrevTradingDayFallback = false;
    let fetched = await executeAdapterForDate(targetDateCompact);
    if (fetched.kind === 'empty_unpublished') {
      const prevTradingIso = previousKrxTradingDay(targetDateCompact);
      const prevTradingCompact = prevTradingIso ? prevTradingIso.replaceAll('-', '') : null;
      if (prevTradingCompact && prevTradingCompact < targetDateCompact) {
        usedPrevTradingDayFallback = true;
        fetched = await executeAdapterForDate(prevTradingCompact);
      }
    }

    const commitFetchedAt = new Date(this.now()).toISOString();

    if (fetched.kind === 'empty_unpublished') {
      return this.recordRejectedIfWritable({
        etfCode,
        asOfDate: targetDateCompact,
        sourceKind: adapterKind,
        reasonCode: 'UPSTREAM_EMPTY_UNPUBLISHED',
        detail: '당일 및 직전 거래일 원천 PDF가 모두 미공시·빈 응답입니다.',
        syncRunId,
        fetchedAt: commitFetchedAt,
        usedPrevTradingDayFallback,
      });
    }

    if (fetched.kind === 'error') {
      return this.recordRejectedIfWritable({
        etfCode,
        asOfDate: targetDateCompact,
        sourceKind: adapterKind,
        reasonCode: fetched.reasonCode,
        detail: fetched.detail,
        syncRunId,
        fetchedAt: commitFetchedAt,
        usedPrevTradingDayFallback,
      });
    }

    // 모든 HTTP I/O 완료 후 트랜잭션 밖에서 순수 검증 수행
    const validated = validateAndNormalizeEtfPdfRows({
      asOfDate: fetched.asOfDate,
      refDay: targetDateCompact,
      rows: fetched.rows,
      knownEtfCodes,
      knownStockCodes,
    });

    if (validated.status === 'rejected') {
      return this.recordRejectedIfWritable({
        etfCode,
        asOfDate: validated.asOfDate ?? targetDateCompact,
        sourceKind: adapterKind,
        reasonCode: validated.rejectReasonCode,
        detail: validated.rejectDetail,
        syncRunId,
        fetchedAt: commitFetchedAt,
        usedPrevTradingDayFallback,
        excludedZeroRowCount: validated.excludedZeroRowCount,
        equityWeight: validated.equityWeight,
        cashWeight: validated.cashWeight,
        nonEquityWeight: validated.nonEquityWeight,
        totalEvalAmount: validated.totalEvalAmount,
        reportedRatioSum: validated.reportedRatioSum,
      });
    }

    // ETF별 짧은 독립 BEGIN IMMEDIATE로 SQLite 원자 적재
    const payloadSha256 = computeVerifiedPayloadSha256({
      etfCode,
      asOfDate: validated.asOfDate,
      sourceKind: adapterKind,
      basis: validated.basis,
      equityWeight: validated.equityWeight,
      cashWeight: validated.cashWeight,
      nonEquityWeight: validated.nonEquityWeight,
      constituents: validated.constituents,
    });

    if (!this.canWriteStore()) {
      return {
        code: etfCode,
        sourceKind: adapterKind,
        outcome: 'rejected',
        asOfDate: validated.asOfDate,
        snapshotId: null,
        constituentCount: 0,
        equityWeight: 0,
        cashWeight: 0,
        nonEquityWeight: 0,
        usedPrevTradingDayFallback,
        reasonCode: 'SERVICE_CLOSED',
        message: '저장소 종료로 스냅샷 적재를 건너뛰었습니다.',
      };
    }

    const saved = this.store.saveEtfConstituentSnapshot({
      status: 'verified',
      etfCode,
      asOfDate: validated.asOfDate,
      sourceKind: adapterKind,
      constituents: validated.constituents,
      excludedZeroRowCount: validated.excludedZeroRowCount,
      equityWeight: validated.equityWeight,
      cashWeight: validated.cashWeight,
      nonEquityWeight: validated.nonEquityWeight,
      totalEvalAmount: validated.totalEvalAmount,
      reportedRatioSum: validated.reportedRatioSum,
      payloadSha256,
      syncRunId,
      fetchedAt: commitFetchedAt,
    });

    return {
      code: etfCode,
      sourceKind: adapterKind,
      outcome: 'verified',
      action: saved.action,
      asOfDate: saved.snapshot.asOfDate,
      snapshotId: saved.snapshot.id,
      constituentCount: saved.snapshot.constituentCount,
      equityWeight: saved.snapshot.equityWeight,
      cashWeight: saved.snapshot.cashWeight,
      nonEquityWeight: saved.snapshot.nonEquityWeight,
      usedPrevTradingDayFallback,
      reasonCode: null,
      message: `${adapterKind} 기준일 ${saved.snapshot.asOfDate} 구성종목 ${saved.snapshot.constituentCount}개 검증 완료`,
    };
  }

  /**
   * ETF 구성종목(PDF) 일별 수집을 실행한다.
   * - `onConcurrent === 'reject_409'`(기본값, HTTP POST): 이미 실행 중이면 `EtfPdfSyncHttpError(409)`를 던진다.
   * - `onConcurrent === 'join'`(장후 후속 훅 등): 동일 `targetDate`·동일 스코프면 진행 중 작업에 합류하고,
   *   범위가 다르면(수동 부분 코드 또는 다른 날짜) 제한 시간 내 선행 완료 대기 후 자기 범위로 1회 후속 실행한다
   *   (대기 상한 초과 시 `skipped_concurrent_different_scope`를 기록·반환한다).
   */
  async sync(
    rawInput: unknown = {},
    options?: {
      syncRunId?: string;
      onConcurrent?: 'reject_409' | 'join';
      joinWaitTimeoutMs?: number;
      _isFollowUpAfterWait?: boolean;
    },
  ): Promise<EtfPdfSyncRunSummary> {
    if (!this.canWriteStore()) {
      throw new EtfPdfSyncHttpError(
        503,
        'SERVER_SHUTTING_DOWN',
        '서버가 종료 중이라 ETF 구성종목 동기화를 시작할 수 없습니다.',
      );
    }

    const parsed = etfPdfSyncInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new EtfPdfSyncHttpError(
        400,
        'INVALID_SYNC_INPUT',
        'ETF 구성종목 동기화 요청 형식을 확인하세요.',
      );
    }

    const todayCompact = seoulDay(this.now()).replaceAll('-', '');
    const targetDateCompact =
      parsed.data.targetDate !== undefined
        ? normalizeEtfAsOfDate(parsed.data.targetDate)
        : todayCompact;
    if (!targetDateCompact) {
      throw new EtfPdfSyncHttpError(
        400,
        'INVALID_TARGET_DATE',
        'targetDate는 실존하는 YYYYMMDD 날짜여야 합니다.',
      );
    }
    if (targetDateCompact > todayCompact) {
      throw new EtfPdfSyncHttpError(
        400,
        'FUTURE_TARGET_DATE',
        '미래 기준일의 ETF 구성종목을 수집할 수 없습니다.',
      );
    }

    const explicitCodes =
      parsed.data.codes !== undefined
        ? validateAndDeduplicateExplicitEtfCodes(parsed.data.codes)
        : null;
    const isAutoScope = explicitCodes === null;

    if (this.activeRun) {
      if (options?.onConcurrent === 'join') {
        const active = this.activeRun;
        const desiredNow = explicitCodes ?? this.selectAutoSyncEtfCodes(targetDateCompact);
        const isMatchingScope =
          active.targetDate === targetDateCompact &&
          active.isAutoScope === isAutoScope &&
          desiredNow.length === active.codesSet.size &&
          desiredNow.every((c) => active.codesSet.has(c));

        if (isMatchingScope) {
          const joined = await active.promise;
          return {
            ...joined,
            concurrentJoinDisposition: 'joined_matching_scope',
          };
        }

        const joinStartedAt = new Date(this.now()).toISOString();
        if (options._isFollowUpAfterWait) {
          const skippedSummary: EtfPdfSyncRunSummary = {
            syncRunId: options.syncRunId ?? randomUUID(),
            trigger: parsed.data.trigger,
            targetDate: targetDateCompact,
            startedAt: joinStartedAt,
            finishedAt: new Date(this.now()).toISOString(),
            totalRequested: desiredNow.length,
            verifiedCount: 0,
            rejectedCount: 0,
            unsupportedCount: 0,
            results: [],
            concurrentJoinDisposition: 'skipped_concurrent_different_scope',
          };
          this.lastSkippedConcurrentJoin = skippedSummary;
          return skippedSummary;
        }

        const waitBudgetMs = Math.max(
          1,
          Math.trunc(options.joinWaitTimeoutMs ?? this.defaultJoinWaitTimeoutMs),
        );
        let timedOutWaiting = false;
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            active.promise.then(
              () => undefined,
              () => undefined,
            ),
            new Promise<void>((resolveTimeout) => {
              waitTimer = setTimeout(() => {
                timedOutWaiting = true;
                resolveTimeout();
              }, waitBudgetMs);
              waitTimer.unref?.();
            }),
          ]);
        } finally {
          if (waitTimer !== undefined) clearTimeout(waitTimer);
        }

        if (timedOutWaiting || this.activeRun !== null || !this.canWriteStore()) {
          const skippedSummary: EtfPdfSyncRunSummary = {
            syncRunId: options.syncRunId ?? randomUUID(),
            trigger: parsed.data.trigger,
            targetDate: targetDateCompact,
            startedAt: joinStartedAt,
            finishedAt: new Date(this.now()).toISOString(),
            totalRequested: desiredNow.length,
            verifiedCount: 0,
            rejectedCount: 0,
            unsupportedCount: 0,
            results: [],
            concurrentJoinDisposition: 'skipped_concurrent_different_scope',
          };
          this.lastSkippedConcurrentJoin = skippedSummary;
          return skippedSummary;
        }

        const followUp = await this.sync(rawInput, {
          ...options,
          _isFollowUpAfterWait: true,
        });
        return {
          ...followUp,
          concurrentJoinDisposition:
            followUp.concurrentJoinDisposition ?? 'executed_followup_after_wait',
        };
      }
      throw new EtfPdfSyncHttpError(
        409,
        'ETF_PDF_SYNC_ACTIVE',
        '이미 ETF 구성종목(PDF) 동기화가 진행 중입니다.',
      );
    }

    const codesToSync = explicitCodes ?? this.selectAutoSyncEtfCodes(targetDateCompact);
    const syncRunId = options?.syncRunId ?? randomUUID();
    const trigger = parsed.data.trigger;
    const startedAt = new Date(this.now()).toISOString();

    const runPromise = (async (): Promise<EtfPdfSyncRunSummary> => {
      this.trippedHostsInRun.clear();
      const master = this.store.masterData();
      const state = this.store.read();
      const seedEtfNames = new Map<string, string>(
        state.instruments.filter((i) => i.market === 'ETF').map((i) => [i.code, i.name]),
      );

      // M1: 종목 마스터(market_instruments)가 비어 있으면 재간접 ETF·국내 상장주 대조가 불가능하므로
      // 외부 HTTP 요청이나 verified 적재를 일절 수행하지 않고 Fail-Closed로 즉시 거부한다.
      if (master.instruments.length === 0) {
        const commitFetchedAt = new Date(this.now()).toISOString();
        const emptyMasterResults: EtfPdfSymbolSyncOutcome[] = [];
        for (const code of codesToSync) {
          if (!this.canWriteStore()) break;
          const fallbackAdapter = detectSupportedEtfAdapterSource(undefined, seedEtfNames.get(code));
          if (fallbackAdapter) {
            emptyMasterResults.push(
              this.recordRejectedIfWritable({
                etfCode: code,
                asOfDate: targetDateCompact,
                sourceKind: fallbackAdapter,
                reasonCode: 'MASTER_INSTRUMENTS_UNAVAILABLE',
                detail:
                  '종목 마스터(market_instruments)가 비어 있어 재간접 ETF·상장주 검증이 불가하므로 수집을 거부합니다.',
                syncRunId,
                fetchedAt: commitFetchedAt,
                usedPrevTradingDayFallback: false,
              }),
            );
          } else {
            emptyMasterResults.push({
              code,
              sourceKind: null,
              outcome: 'rejected',
              asOfDate: targetDateCompact,
              snapshotId: null,
              constituentCount: 0,
              equityWeight: 0,
              cashWeight: 0,
              nonEquityWeight: 0,
              usedPrevTradingDayFallback: false,
              reasonCode: 'MASTER_INSTRUMENTS_UNAVAILABLE',
              message:
                'MASTER_INSTRUMENTS_UNAVAILABLE: 종목 마스터(market_instruments)가 비어 있어 수집을 거부합니다.',
            });
          }
        }
        const emptyMasterSummary: EtfPdfSyncRunSummary = {
          syncRunId,
          trigger,
          targetDate: targetDateCompact,
          startedAt,
          finishedAt: new Date(this.now()).toISOString(),
          totalRequested: codesToSync.length,
          verifiedCount: 0,
          rejectedCount: emptyMasterResults.filter((r) => r.outcome === 'rejected').length,
          unsupportedCount: emptyMasterResults.filter((r) => r.outcome === 'unsupported').length,
          results: emptyMasterResults,
        };
        this.lastCompletedRun = emptyMasterSummary;
        return emptyMasterSummary;
      }

      const masterMap = new Map<string, MasterInstrument>(
        master.instruments.map((i) => [i.code, i]),
      );
      const knownEtfCodes = new Set<string>(
        master.instruments.filter((i) => i.kind === 'etf' || i.group === 'EF').map((i) => i.code),
      );
      for (const code of seedEtfNames.keys()) knownEtfCodes.add(code);
      const knownStockCodes = new Set<string>(
        master.instruments.filter((i) => i.kind === 'stock' && i.group !== 'EF').map((i) => i.code),
      );

      const results: EtfPdfSymbolSyncOutcome[] = [];
      for (const code of codesToSync) {
        if (!this.canWriteStore()) break;
        const outcome = await this.syncSingleSymbol({
          etfCode: code,
          targetDateCompact,
          syncRunId,
          masterMap,
          seedEtfNames,
          knownEtfCodes,
          knownStockCodes,
        });
        if (outcome.sourceKind === 'kodex_api' && !this.getActiveHostTrip('www.samsungfund.com')) {
          this.lastKodexSymbolCompletedAtMs = Date.now();
        }
        results.push(outcome);
      }

      const summary: EtfPdfSyncRunSummary = {
        syncRunId,
        trigger,
        targetDate: targetDateCompact,
        startedAt,
        finishedAt: new Date(this.now()).toISOString(),
        totalRequested: codesToSync.length,
        verifiedCount: results.filter((r) => r.outcome === 'verified').length,
        rejectedCount: results.filter((r) => r.outcome === 'rejected').length,
        unsupportedCount: results.filter((r) => r.outcome === 'unsupported').length,
        results,
      };
      this.lastCompletedRun = summary;
      return summary;
    })();

    const trackedPromise: Promise<EtfPdfSyncRunSummary> = runPromise.finally(() => {
      this.trippedHostsInRun.clear();
      if (this.activeRun?.promise === trackedPromise) {
        this.activeRun = null;
      }
    });

    this.activeRun = {
      syncRunId,
      trigger,
      targetDate: targetDateCompact,
      isAutoScope,
      codesSet: new Set(codesToSync),
      startedAt,
      promise: trackedPromise,
    };

    return await trackedPromise;
  }
}

/**
 * 과거 `verified` 스냅샷을 즉시 무효화(`superseded_by_content_rejection`)해야 하는
 * **실제 ETF PDF 바스켓 구성 내용 위반 사유** 명시적 화이트리스트.
 * - 요청·네트워크·HTTP·일시 스냅샷 드리프트·매핑 조회 단계 오류(`KODEX_FID_NOT_FOUND`, `SCHEMA_MISMATCH`,
 *   `SOURCE_BINDING_MISMATCH`, `TIGER_SNAPSHOT_DRIFT`, `UPSTREAM_*`, `HTTP_*` 등)는 구성 내용 위반이 아니므로 제외하여
 *   TTL 내 직전 `verified` 스냅샷(예: 직전 거래일 폴백 수집본)을 오무효화하지 않는다.
 */
export const CONTENT_REJECTION_REASONS: ReadonlySet<string> = new Set([
  'EMPTY_CONSTITUENTS',
  'DUPLICATE_CONSTITUENT_CODE',
  'DUPLICATE_COMPONENT_CODE',
  'INVALID_CONSTITUENT_CODE',
  'INVALID_CONSTITUENT_WEIGHT',
  'NON_POSITIVE_EQUITY_WEIGHT',
  'EQUITY_SUM_MISMATCH',
  'CASH_WEIGHT_OUT_OF_RANGE',
  'CASH_WEIGHT_EXCEEDED',
  'NON_EQUITY_WEIGHT_OUT_OF_RANGE',
  'NON_EQUITY_WEIGHT_EXCEEDED',
  'EQUITY_PLUS_CASH_OUT_OF_RANGE',
  'TOTAL_WEIGHT_OUT_OF_RANGE',
  'INVARIANT_FAILED',
  'DERIVATIVE_ROW_DETECTED',
  'CASH_CODE_NAME_CONFLICT',
  'FUND_OF_FUNDS_CONSTITUENT',
  'FUND_OF_FUNDS_ETF_DETECTED',
  'NON_EQUITY_NONZERO_SHARES',
  'NON_ZERO_SHARES_NON_EQUITY',
  'NON_FINITE_NUMERIC_FIELD',
  'NEGATIVE_EVAL_AMOUNT',
  'NEGATIVE_SHARES',
  'NEGATIVE_REPORTED_RATIO',
  'UNVALUED_SHARES_ROW',
  'MIXED_WEIGHT_BASIS',
  'MISSING_WEIGHT_BASIS',
  'PARTIAL_REPORTED_RATIO',
  'NON_POSITIVE_TOTAL_EVAL_AMOUNT',
  'REPORTED_RATIO_SUM_OUT_OF_RANGE',
  'RATIO_EVAL_DIVERGENCE',
  'ZERO_WEIGHT_POSITIVE_SHARES',
  'ZERO_WEIGHT_UNKNOWN_SHARES',
]);

const CONTENT_REJECTION_REASON_PREFIXES = [
  'DERIVATIVE_',
  'FUND_OF_FUNDS_',
  'CASH_WEIGHT_',
  'CASH_CODE_',
  'NON_EQUITY_',
  'UNREGISTERED_',
  'DUPLICATE_CONSTITUENT_',
  'DUPLICATE_COMPONENT_',
  'INVARIANT_',
  'ZERO_WEIGHT_',
] as const;

/**
 * `rejected` 스냅샷의 `reject_reason`이 실제 ETF 바스켓 구성 내용 위반 사유인지 판정한다.
 */
export function isContentEtfRejectReason(
  rejectReason: string | null | undefined,
): boolean {
  if (typeof rejectReason !== 'string') return false;
  const token = rejectReason.trim().split(/[:\s]/, 1)[0]?.toUpperCase() ?? '';
  if (!token) return false;
  if (CONTENT_REJECTION_REASONS.has(token)) return true;
  return CONTENT_REJECTION_REASON_PREFIXES.some((prefix) => token.startsWith(prefix));
}

/**
 * `rejected` 스냅샷의 `reject_reason`이 비-내용(전송·HTTP·타임아웃·요청/매핑/드리프트) 사유인지 판정한다.
 * - `true`: TTL 내 직전 `verified` 스냅샷 계속 신뢰.
 * - `false`: 실제 바스켓 구성 내용 위반 사유(`isContentEtfRejectReason === true` → 직전 `verified` 즉시 무효화).
 */
export function isTransientTransportEtfRejectReason(
  rejectReason: string | null | undefined,
): boolean {
  if (typeof rejectReason !== 'string' || rejectReason.trim().length === 0) return false;
  return !isContentEtfRejectReason(rejectReason);
}

export type ConstituentCodeValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid_domestic_equity_code'
        | 'unregistered_constituent_code'
        | 'fund_of_funds_constituent'
        | 'non_stock_constituent'
        | 'non_equity_band_code';
    };

/**
 * SQLite 스냅샷 읽기 단계와 KIS 폴백 단계가 100% 공유하는 단일 구성종목 코드 검증 함수(Split-Brain 원천 차단).
 * - 기본 6자리 형식 위반 및 더미 `000000` 즉시 거부.
 * - `masterInstruments.size > 0`일 때 등록된 비-ETF 국내 주식(`kind === 'stock' && group !== 'EF'`)만 허용하고 미등록 코드는 대역 무관(`0`~`9` 전체) 즉시 거부.
 * - `masterInstruments`가 비어 있거나 미전달된 레거시 호출에서는 `5`~`8`번 비주식 대역(`KRX_NON_EQUITY_BAND_CODE_REGEX`)을 거부한다.
 */
export function validateResolvedConstituentCode(
  code: string,
  masterInstruments?: ReadonlyMap<string, Pick<MasterInstrument, 'kind' | 'group'>>,
): ConstituentCodeValidationResult {
  if (!DOMESTIC_EQUITY_CODE_REGEX.test(code) || code === '000000') {
    return { ok: false, reason: 'invalid_domestic_equity_code' };
  }
  if (masterInstruments && masterInstruments.size > 0) {
    const masterItem = masterInstruments.get(code);
    if (!masterItem) {
      return { ok: false, reason: 'unregistered_constituent_code' };
    }
    if (masterItem.kind === 'etf' || masterItem.group === 'EF') {
      return { ok: false, reason: 'fund_of_funds_constituent' };
    }
    if (masterItem.kind !== 'stock') {
      return { ok: false, reason: 'non_stock_constituent' };
    }
    return { ok: true };
  }
  if (KRX_NON_EQUITY_BAND_CODE_REGEX.test(code)) {
    return { ok: false, reason: 'non_equity_band_code' };
  }
  return { ok: true };
}

export type ResolvedFreshEtfBasketSync =
  | {
      readonly ok: true;
      readonly origin: 'sqlite_snapshot';
      readonly sourceKind: EtfPdfSourceKind;
      readonly snapshotId: number;
      readonly asOfDate: string;
      readonly fetchedAt: string;
      readonly weights: Map<string, number>;
      readonly equityWeight: number;
      readonly cashWeight: number;
      readonly nonEquityWeight: number;
    }
  | {
      readonly ok: false;
      readonly status: 'missing' | 'stale' | 'invalid';
      readonly reason: string;
      readonly snapshotMeta: StoredEtfConstituentSnapshotMeta | null;
    };

/**
 * `SignalBook`과 `morning-exposure`가 100% 공유하는 동기 SQLite 스냅샷 우선 리졸버.
 * - 외부 HTTP 호출 `0`회 · 비동기 I/O `0`회.
 * - 결정론적 최신 `verified` 스냅샷 조회 → 더 최신 기준일/수집시각의 내용 검증 `rejected` 존재 시 즉시 무효화(`superseded_by_content_rejection`)
 *   → 신선도 TTL(`checkCalendarFreshness` + `<= 2` 거래일 + `<= 7d` 벽시계 + `asOfDate <= refDay`)
 *   → 단일 공유 구성종목 코드 검증(`validateResolvedConstituentCode`) 및 단일 공유 바스켓 불변식(`verifyEtfBasketInvariants`)을 통과해야만 반환한다.
 */
export function resolveFreshVerifiedEtfBasketSync(options: {
  readonly store: Store;
  readonly etfCode: string;
  readonly refDay: string;
  readonly nowMs: number;
  readonly masterInstruments?: ReadonlyMap<string, Pick<MasterInstrument, 'kind' | 'group'>>;
}): ResolvedFreshEtfBasketSync {
  const snap = options.store.getLatestVerifiedEtfSnapshot(options.etfCode);
  if (!snap) {
    return {
      ok: false,
      status: 'missing',
      reason: 'no_verified_snapshot',
      snapshotMeta: null,
    };
  }

  const newerRejections = options.store.listEtfRejectedSnapshotsNewerThan({
    etfCode: options.etfCode,
    asOfDate: snap.asOfDate,
    fetchedAt: snap.fetchedAt,
    id: snap.id,
  });
  if (newerRejections.some((rej) => isContentEtfRejectReason(rej.rejectReason))) {
    return {
      ok: false,
      status: 'invalid',
      reason: 'superseded_by_content_rejection',
      snapshotMeta: snap,
    };
  }

  const freshness = evaluateEtfSnapshotFreshness(
    { asOfDate: snap.asOfDate, fetchedAt: snap.fetchedAt },
    { refDay: options.refDay, nowMs: options.nowMs },
  );
  if (!freshness.fresh) {
    return {
      ok: false,
      status: 'stale',
      reason: freshness.reason ?? 'expired',
      snapshotMeta: snap,
    };
  }

  const weights = new Map<string, number>();
  for (const c of snap.constituents) {
    const codeCheck = validateResolvedConstituentCode(c.code, options.masterInstruments);
    if (!codeCheck.ok) {
      return {
        ok: false,
        status: 'invalid',
        reason: codeCheck.reason,
        snapshotMeta: snap,
      };
    }
    if (weights.has(c.code)) {
      return {
        ok: false,
        status: 'invalid',
        reason: 'duplicate_constituent_code',
        snapshotMeta: snap,
      };
    }
    weights.set(c.code, c.weight);
  }

  const invariant = verifyEtfBasketInvariants({
    constituents: weights,
    equityWeight: snap.equityWeight,
    cashWeight: snap.cashWeight,
    nonEquityWeight: snap.nonEquityWeight,
  });
  if (!invariant.ok) {
    return {
      ok: false,
      status: 'invalid',
      reason: invariant.reasonCode,
      snapshotMeta: snap,
    };
  }

  return {
    ok: true,
    origin: 'sqlite_snapshot',
    sourceKind: snap.sourceKind,
    snapshotId: snap.id,
    asOfDate: snap.asOfDate,
    fetchedAt: snap.fetchedAt,
    weights,
    equityWeight: invariant.equityWeight,
    cashWeight: invariant.cashWeight,
    nonEquityWeight: invariant.nonEquityWeight,
  };
}

export type ThreeTierEtfBasketResolution =
  | {
      readonly ok: true;
      readonly origin: 'sqlite_snapshot' | 'kis_fallback';
      readonly sourceKind: EtfPdfSourceKind;
      readonly snapshotId: number | null;
      readonly asOfDate: string;
      readonly weights: Map<string, number>;
      readonly equityWeight: number;
      readonly cashWeight: number;
      readonly nonEquityWeight: number;
    }
  | {
      readonly ok: false;
      readonly origin: 'kis_untrusted';
      readonly untrustedWeights: Map<string, number>;
      readonly snapshotMissReason: string;
    }
  | {
      readonly ok: false;
      readonly origin: 'kis_error';
      readonly kisError: unknown;
      readonly snapshotMissReason: string;
    };

/**
 * `buildAutopilotSignalBook`과 `applyExposure`(`morning-exposure.ts`)가 공유하는 3단계 ETF 바스켓 리졸버:
 * ① SQLite 신선 `verified` 스냅샷(동기 · 외부 HTTP 0회) → ② `kis.etfWeights` 폴백 → ③ Fail-Closed 거부.
 */
export async function resolveEtfBasketThreeTier(options: {
  readonly store: Store;
  readonly kis: Pick<KisClient, 'etfWeights'>;
  readonly etfCode: string;
  readonly refDay: string;
  readonly nowMs: number;
  readonly masterInstruments?: ReadonlyMap<string, Pick<MasterInstrument, 'kind' | 'group'>>;
}): Promise<ThreeTierEtfBasketResolution> {
  const syncRes = resolveFreshVerifiedEtfBasketSync(options);
  if (syncRes.ok) {
    return {
      ok: true,
      origin: 'sqlite_snapshot',
      sourceKind: syncRes.sourceKind,
      snapshotId: syncRes.snapshotId,
      asOfDate: syncRes.asOfDate,
      weights: syncRes.weights,
      equityWeight: syncRes.equityWeight,
      cashWeight: syncRes.cashWeight,
      nonEquityWeight: syncRes.nonEquityWeight,
    };
  }

  if (syncRes.reason === 'superseded_by_content_rejection') {
    return {
      ok: false,
      origin: 'kis_untrusted',
      untrustedWeights: new Map(),
      snapshotMissReason: syncRes.reason,
    };
  }

  try {
    const kisWeights = await options.kis.etfWeights(options.etfCode);
    for (const compCode of kisWeights.keys()) {
      const codeCheck = validateResolvedConstituentCode(compCode, options.masterInstruments);
      if (!codeCheck.ok) {
        return {
          ok: false,
          origin: 'kis_untrusted',
          untrustedWeights: kisWeights,
          snapshotMissReason: syncRes.reason,
        };
      }
    }
    const check = verifyEtfBasketInvariants({
      constituents: kisWeights,
      cashWeight: 0,
      nonEquityWeight: 0,
    });
    if (!check.ok) {
      return {
        ok: false,
        origin: 'kis_untrusted',
        untrustedWeights: kisWeights,
        snapshotMissReason: syncRes.reason,
      };
    }
    return {
      ok: true,
      origin: 'kis_fallback',
      sourceKind: 'kis_api',
      snapshotId: null,
      asOfDate: normalizeEtfAsOfDate(options.refDay) ?? options.refDay.replaceAll('-', ''),
      weights: kisWeights,
      equityWeight: check.equityWeight,
      cashWeight: 0,
      nonEquityWeight: 0,
    };
  } catch (kisError) {
    return {
      ok: false,
      origin: 'kis_error',
      kisError,
      snapshotMissReason: syncRes.reason,
    };
  }
}
