import { seoulDay } from './morning.ts';
import { addDays, marketDate } from '../shared/market-data.ts';
import {
  MACRO_SERIES_META,
  MIN_MACRO_SERIES_FROM_YMD,
  MacroQueryValidationError,
  macroSeriesIdSchema,
  parseMacroSeriesSearchParams,
  type MacroObservation,
  type MacroSeriesId,
  type MacroSeriesItemResult,
  type MacroSeriesQueryInput,
  type MacroSeriesResponse,
} from '../shared/macro-history.ts';

/** FRED 공식 CSV 고정 Origin 및 경로 (임의 호스트·경로 주입 차단). */
export const FRED_FIXED_ORIGIN = 'https://fred.stlouisfed.org';
export const FRED_FIXED_CSV_PATH = '/graph/fredgraph.csv';

/** FRED 공식 JSON API 고정 Origin 및 경로 (`FRED_API_KEY` 설정 시 1차 주 경로). */
export const FRED_API_FIXED_ORIGIN = 'https://api.stlouisfed.org';
export const FRED_API_OBSERVATIONS_PATH = '/fred/series/observations';

/** CBOE 공식 VIX 일별 역사 CSV 고정 Origin 및 경로 (`VIXCLS` 무인증 공식 폴백). */
export const CBOE_VIX_FIXED_ORIGIN = 'https://cdn-api.cboe.com';
export const CBOE_VIX_CSV_PATH = '/api/global/us_indices/daily_prices/VIX_History.csv';

/** 미 연준 H.15 DDP 공식 CSV 고정 Origin·경로·시리즈 식별자 (`DGS10` 무인증 공식 폴백). */
export const FED_H15_FIXED_ORIGIN = 'https://www.federalreserve.gov';
export const FED_H15_CSV_PATH = '/datadownload/Output.aspx';
export const FED_H15_DGS10_SERIES_PARAM = 'bf17364827e38702b42a58cf8eaa3f78';
export const FED_H15_DGS10_COLUMN_ID = 'RIFLGFCY10_N.B';
/** 기본 10년 버킷(3,665일 ≈ 2,600영업일)을 넉넉히 포괄하는 H.15 `lastobs` 개수 (~200KiB). */
export const FED_H15_DEFAULT_LASTOBS = 3000;

/** 시리즈당 단일 업스트림 시도 타임아웃 (`8,000ms`). */
export const MACRO_SERIES_TIMEOUT_MS = 8_000;
/** 큐 대기·재시도·폴백을 모두 포함하는 단일 `query()` 전체 시간 예산 (`12,000ms`, 프론트 15s 타임아웃 미만 보장). */
export const MACRO_QUERY_TIMEOUT_MS = 12_000;
/** 공식 무인증 폴백(CBOE·연준 H.15)이 존재하는 시리즈를 위해 FRED 1차 시도에 남겨두는 최소 폴백 여유 시간 상한 (`2,500ms`). */
const MACRO_FALLBACK_RESERVE_MAX_MS = 2_500;
/** `fredgraph.csv` 스트리밍 누적 바이트 하드 상한 (`512 KiB`). */
export const MACRO_SERIES_MAX_BYTES = 512 * 1024;
/** CBOE VIX 전 역사 CSV 스트리밍 누적 바이트 상한 (`1 MiB`, 실측 약 `476 KiB`). */
export const MACRO_SERIES_CBOE_MAX_BYTES = 1024 * 1024;
/** FRED 공식 JSON API 및 연준 H.15 전 역사 CSV 스트리밍 누적 바이트 상한 (`2 MiB`, 실측 최대 약 `1.6 MiB`). */
export const MACRO_SERIES_JSON_MAX_BYTES = 2 * 1024 * 1024;
/** 정상 파싱된 버킷 신선 인메모리 캐시 TTL (`15분`). */
export const MACRO_CACHE_TTL_MS = 15 * 60 * 1000;
/** 신선 TTL 만료 후 업스트림 장애 시 직전 성공 버킷을 폴백 허용하는 최대 보관 창 (`24시간`). */
export const MACRO_STALE_FALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
/** 기본 버킷 선행 수집 일수 (`서버 오늘 - 3,665일`, 10년 평가 + 워밍업 포괄). */
export const DEFAULT_MACRO_BUCKET_LOOKBACK_DAYS = 3665;
/**
 * 기본 버킷보다 과거 구간 요청(`from < 오늘 - 3,665일`)에 사용하는 단일 고정 확장 버킷 시작일.
 * FRED 4종 전 역사 시계열 최대 크기가 약 275KiB(`<< 512KiB`)이므로 단일 고정 시작일로 정규화해
 * 과거 `from` 변조 스탬피드(동시·순차 구간 이동)에서도 시리즈당 업스트림 호출을 정확히 1회로 제한한다.
 */
export const EXTENDED_MACRO_BUCKET_FIXED_FROM_YMD = MIN_MACRO_SERIES_FROM_YMD;
/** 전체 인메모리 버킷 캐시 최대 엔트리 상한 (`4시리즈 × {default, extended} = 8`). */
export const MAX_MACRO_CACHE_ENTRIES = 8;
/** `fredgraph.csv` 일시 장애(403/429/5xx/타임아웃) 시 기본 백오프 재시도 간격(ms). */
export const DEFAULT_FRED_CSV_RETRY_DELAYS_MS: readonly number[] = [250, 750];
/** `*.stlouisfed.org` 직렬 호출 간 최소 간격(ms). */
export const DEFAULT_STLOUISFED_SPACING_MS = 120;

const STRICT_FINITE_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ALLOWED_CSV_MEDIA_TYPES = new Set([
  'text/csv',
  'application/csv',
  'text/plain',
  'application/vnd.ms-excel',
]);

/** `Content-Type` 헤더에서 파라미터(`; charset=...`)를 제외한 소문자 media type 본체만 추출한다. */
function extractMediaType(contentTypeHeader: string | null): string {
  if (!contentTypeHeader) return '';
  const semiIdx = contentTypeHeader.indexOf(';');
  const raw = semiIdx >= 0 ? contentTypeHeader.slice(0, semiIdx) : contentTypeHeader;
  return raw.trim().toLowerCase();
}

/** RFC 6838 §4.2 단일 subtype 최대 길이 (`127`자). */
const RFC6838_SUBTYPE_MAX_LEN = 127;
/** RFC 6838 §4.2 단일 subtype 규칙(영숫자 시작·허용 토큰 문자셋)을 만족하는 JSON subtype 패턴. */
const STRICT_JSON_SUBTYPE_RE = /^(?:json|[a-z0-9][a-z0-9!#$&^_.+-]*\+json)$/;

/** JSON 응답의 엄격한 media type(`application/json` 또는 RFC 6838 §4.2 `application/*+json`) 여부를 검증한다. */
function isAllowedJsonMediaType(contentTypeHeader: string | null): boolean {
  const mediaType = extractMediaType(contentTypeHeader);
  if (!mediaType.startsWith('application/')) return false;
  const subtype = mediaType.slice('application/'.length);
  return subtype.length <= RFC6838_SUBTYPE_MAX_LEN && STRICT_JSON_SUBTYPE_RE.test(subtype);
}

/** CSV 응답의 엄격한 media type 화이트리스트 여부를 검증한다. */
function isAllowedCsvMediaType(contentTypeHeader: string | null): boolean {
  return ALLOWED_CSV_MEDIA_TYPES.has(extractMediaType(contentTypeHeader));
}

/**
 * `fetch(..., { redirect: 'error' })`가 리다이렉트를 거부해 던진 예외(Node/undici의 `cause: Error('unexpected redirect')` 포함)를 판별한다.
 * 리다이렉트 거부는 보안 정책 위반이므로 절대 재시도하지 않는다.
 */
function isFetchRedirectRejectionError(err: unknown): boolean {
  let cursor: unknown = err;
  for (let depth = 0; depth < 4 && cursor != null; depth += 1) {
    if (typeof cursor === 'object') {
      const code = (cursor as { code?: unknown }).code;
      if (typeof code === 'string' && /redirect/i.test(code)) return true;
      const message = (cursor as { message?: unknown }).message;
      if (typeof message === 'string' && /redirect/i.test(message)) return true;
      cursor = (cursor as { cause?: unknown }).cause;
    } else if (typeof cursor === 'string') {
      return /redirect/i.test(cursor);
    } else {
      break;
    }
  }
  return false;
}

/** 외부 URL·API 키·스택을 절대 포함하지 않는 공개 안전 오류. */
class MacroUpstreamSafeError extends Error {
  constructor(
    readonly publicMessage: string,
    readonly retryable = false,
    readonly timedOut = false,
  ) {
    super(publicMessage);
    this.name = 'MacroUpstreamSafeError';
  }
}

interface DeadlineBox {
  value: number;
}

interface CachedMacroBucket {
  seriesId: MacroSeriesId;
  bucketKind: 'default' | 'extended';
  bucketFromYmd: string;
  observations: readonly MacroObservation[];
  fetchedAt: string;
  expiresAtMs: number;
  staleUntilMs: number;
}

interface InFlightBucketJob {
  bucketFromYmd: string;
  initialDeadlineMs: number;
  deadlineBox: DeadlineBox;
  promise: Promise<CachedMacroBucket>;
}

export interface MacroHistoryServiceOptions {
  transport?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** 큐 대기·재시도·폴백을 모두 포함한 단일 `query()` 전체 시간 예산(ms, 기본 `12,000ms`). */
  queryTimeoutMs?: number;
  maxBytes?: number;
  jsonMaxBytes?: number;
  cacheTtlMs?: number;
  staleTtlMs?: number;
  /** 선택적 공식 FRED API 키. 설정 시 `api.stlouisfed.org` JSON API를 1차 주 경로로 사용한다. */
  fredApiKey?: string;
  /** `fredgraph.csv` 일시 장애 재시도 지연 배열(ms). 테스트에서는 `[0, 0]` 또는 `[]` 주입 가능. */
  retryDelaysMs?: readonly number[];
  /** `*.stlouisfed.org` 직렬 호출 간 최소 대기(ms). */
  stLouisFedSpacingMs?: number;
  /** 테스트 결정론을 위한 주입 가능한 대기 함수. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** `'YYYYMMDD'`를 `'YYYY-MM-DD'`로 변환한다. */
function ymdToIso(ymd: string): string {
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

/**
 * 제어문자·공백을 제외한 유효한 FRED API 키를 정규화한다(빈 값·제어문자 포함 시 빈 문자열 반환).
 */
function normalizeFredApiKey(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return '';
  return trimmed;
}

/**
 * 버킷 시작일·요구 시작일을 최소 하한(`19000101`) 이상으로 클램프한다.
 * 어떤 내부 경로에서도 `19000101` 이전 날짜로 `single-flight` 및 시리즈 캐시를 우회하지 못하게 보장한다.
 */
export function clampMacroBucketFromYmd(ymd: string): string {
  return ymd < EXTENDED_MACRO_BUCKET_FIXED_FROM_YMD ? EXTENDED_MACRO_BUCKET_FIXED_FROM_YMD : ymd;
}

/** 내부 버킷 선택 및 하한 클램프 계산 결과. */
export interface ResolvedMacroBucketPlan {
  bucketKind: 'default' | 'extended';
  desiredBucketFromYmd: string;
  effectiveRequiredFromYmd: string;
}

/**
 * 요청 시작일과 서버 기준 오늘 일자로부터 버킷 종류, 조회 시작일, 캐시·`single-flight` 비교용 시작일을 계산한다.
 * 모든 시작일은 `max(date, '19000101')` 하한으로 클램프한다.
 */
export function resolveMacroBucketPlan(
  fromYmd: string,
  todayYmd: string,
): ResolvedMacroBucketPlan {
  const defaultBucketFromYmd = clampMacroBucketFromYmd(
    addDays(todayYmd, -DEFAULT_MACRO_BUCKET_LOOKBACK_DAYS),
  );
  const effectiveRequiredFromYmd = clampMacroBucketFromYmd(fromYmd);
  const bucketKind: 'default' | 'extended' =
    effectiveRequiredFromYmd >= defaultBucketFromYmd ? 'default' : 'extended';
  const desiredBucketFromYmd = clampMacroBucketFromYmd(
    bucketKind === 'default' ? defaultBucketFromYmd : EXTENDED_MACRO_BUCKET_FIXED_FROM_YMD,
  );
  return {
    bucketKind,
    desiredBucketFromYmd,
    effectiveRequiredFromYmd,
  };
}

/**
 * 화이트리스트 검증된 시리즈 ID와 버킷 시작일(`YYYYMMDD`)만으로 고정 FRED CSV URL을 생성한다.
 */
export function buildFixedFredCsvUrl(seriesId: MacroSeriesId, bucketFromYmd: string): string {
  const safeId = macroSeriesIdSchema.parse(seriesId);
  const safeFrom = clampMacroBucketFromYmd(marketDate.parse(bucketFromYmd));
  return `${FRED_FIXED_ORIGIN}${FRED_FIXED_CSV_PATH}?id=${safeId}&cosd=${ymdToIso(safeFrom)}`;
}

/**
 * 화이트리스트 검증된 시리즈 ID·버킷 시작일·API 키만으로 고정 FRED 공식 JSON API URL을 생성한다.
 */
export function buildFixedFredApiUrl(
  seriesId: MacroSeriesId,
  bucketFromYmd: string,
  apiKey: string,
): string {
  const safeId = macroSeriesIdSchema.parse(seriesId);
  const safeFrom = clampMacroBucketFromYmd(marketDate.parse(bucketFromYmd));
  const safeKey = normalizeFredApiKey(apiKey);
  if (!safeKey) {
    throw new MacroUpstreamSafeError('외부 지표 API 키 형식이 올바르지 않습니다.');
  }
  const qs = new URLSearchParams({
    series_id: safeId,
    observation_start: ymdToIso(safeFrom),
    file_type: 'json',
    api_key: safeKey,
  });
  return `${FRED_API_FIXED_ORIGIN}${FRED_API_OBSERVATIONS_PATH}?${qs.toString()}`;
}

/** CBOE 공식 VIX 일별 역사 CSV 고정 URL을 반환한다. */
export function buildFixedCboeVixCsvUrl(): string {
  return `${CBOE_VIX_FIXED_ORIGIN}${CBOE_VIX_CSV_PATH}`;
}

/**
 * 미 연준 H.15 DDP 공식 CSV 고정 URL을 생성한다.
 * 기본 버킷(`default`)은 `lastobs=3000`(~200KiB, 11.5년 이상)을 사용하고,
 * 과거 확장 버킷(`extended`)은 `lastobs=`(전체 이력, 1962년~, ~1.0MiB)을 사용한다.
 */
export function buildFixedFedH15Dgs10CsvUrl(bucketKind: 'default' | 'extended' = 'default'): string {
  const lastObs = bucketKind === 'default' ? String(FED_H15_DEFAULT_LASTOBS) : '';
  const qs = new URLSearchParams({
    rel: 'H15',
    series: FED_H15_DGS10_SERIES_PARAM,
    lastobs: lastObs,
    from: '',
    to: '',
    filetype: 'csv',
    label: 'include',
    layout: 'seriescolumn',
  });
  return `${FED_H15_FIXED_ORIGIN}${FED_H15_CSV_PATH}?${qs.toString()}`;
}

/**
 * 응답 최종 URL이 존재하는 경우 정확히 허용된 HTTPS 고정 Origin·경로(기본 포트·무자격증명)인지 재검증한다.
 */
function assertAllowedResponseOriginAndPath(
  responseUrl: string,
  expectedOrigin: string,
  expectedPathname: string,
): void {
  if (!responseUrl) return;
  if (!URL.canParse(responseUrl)) {
    throw new MacroUpstreamSafeError('외부 지표 출처 검증에 실패했습니다.');
  }
  const parsed = new URL(responseUrl);
  if (
    parsed.protocol !== 'https:' ||
    parsed.origin !== expectedOrigin ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== expectedPathname
  ) {
    throw new MacroUpstreamSafeError('외부 지표 출처 검증에 실패했습니다.');
  }
}

/**
 * 바이트 상한을 사람이 읽기 쉬운 단위로 표기한다(기존 `512KiB` 오류 메시지 호환 포함).
 */
function formatByteCapLabel(maxBytes: number): string {
  if (maxBytes % (1024 * 1024) === 0) {
    return `${maxBytes / (1024 * 1024)}MiB`;
  }
  if (maxBytes % 1024 === 0) {
    return `${maxBytes / 1024}KiB`;
  }
  return `${maxBytes}B`;
}

/**
 * `Content-Length`를 신뢰하지 않고 스트림 청크의 실제 누적 바이트를 세어
 * `maxBytes` 초과 즉시 스트림을 취소하고 예외를 던진다.
 */
async function readStreamWithByteCap(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  for (;;) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', true, true);
    }
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MacroUpstreamSafeError(
          `외부 지표 응답 크기가 허용 상한(${formatByteCapLabel(maxBytes)})을 초과했습니다.`,
        );
      }
      chunks.push(value);
    }
  }

  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 단일 CSV 행을 RFC 4180 쌍따옴표 규칙으로 안전하게 분리한다.
 */
function splitCsvRow(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * FRED CSV 원문을 파싱·검증하여 오름차순 정렬된 관측 배열을 반환한다.
 * - `observation_date,<ID>` 및 `DATE,<ID>` 양쪽 헤더를 허용하며 `text/html`이나 타 헤더는 거부한다.
 * - 결측 표기(`'.'`, 빈 값, 비유한 수치), 비실재 달력일, `19000101` 미만·허용 미래 상한(`maxAllowedYmd`) 초과 행을 제거한다.
 * - 유효 관측치가 `0`개이면 실패(`MacroUpstreamSafeError`)로 처리하여 빈 배열 캐시 오염을 차단한다.
 */
export function parseFredCsv(
  rawCsv: string,
  seriesId: MacroSeriesId,
  maxAllowedYmd: string,
): MacroObservation[] {
  const cleaned = rawCsv.replace(/^\uFEFF/, '').trim();
  if (!cleaned || /<!doctype\s+html|<html\b/i.test(cleaned)) {
    throw new MacroUpstreamSafeError('외부 지표 CSV 응답 형식이 올바르지 않습니다.');
  }

  const lines = cleaned.split(/\r?\n/);
  const header = lines[0]?.trim() ?? '';
  if (header !== `observation_date,${seriesId}` && header !== `DATE,${seriesId}`) {
    throw new MacroUpstreamSafeError('외부 지표 CSV 헤더 형식이 올바르지 않습니다.');
  }

  const byDate = new Map<string, number>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const cols = line.split(',');
    if (cols.length !== 2) continue;

    const rawDate = cols[0].trim();
    const rawVal = cols[1].trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;
    if (!rawVal || rawVal === '.' || !STRICT_FINITE_NUMBER_RE.test(rawVal)) continue;

    const compactYmd = rawDate.replaceAll('-', '');
    if (compactYmd < MIN_MACRO_SERIES_FROM_YMD || compactYmd > maxAllowedYmd) continue;
    if (!marketDate.safeParse(compactYmd).success) continue;

    const numericVal = Number(rawVal);
    if (!Number.isFinite(numericVal)) continue;
    byDate.set(compactYmd, numericVal);
  }

  const observations = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, value]) => ({ date, value }));

  if (observations.length === 0) {
    throw new MacroUpstreamSafeError('외부 지표의 유효 관측치가 없습니다.');
  }
  return observations;
}

/**
 * FRED 공식 JSON API(`/fred/series/observations`) 응답을 파싱·검증해 오름차순 정렬된 관측 배열을 반환한다.
 * - 결측 표기(`'.'`, 빈 문자열, 비유한 수치), 비실재 달력일, `19000101` 미만 및 `maxAllowedYmd` 초과 행을 제외한다.
 * - 유효 관측치가 `0`개이면 실패(`MacroUpstreamSafeError`)로 처리한다.
 */
export function parseFredJsonObservations(
  rawJson: string,
  maxAllowedYmd: string,
): MacroObservation[] {
  const cleaned = rawJson.replace(/^\uFEFF/, '').trim();
  if (!cleaned || /<!doctype\s+html|<html\b/i.test(cleaned)) {
    throw new MacroUpstreamSafeError('외부 지표 JSON 응답 형식이 올바르지 않습니다.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new MacroUpstreamSafeError('외부 지표 JSON 응답 형식이 올바르지 않습니다.');
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('observations' in parsed) ||
    !Array.isArray((parsed as { observations?: unknown }).observations)
  ) {
    throw new MacroUpstreamSafeError('외부 지표 JSON 응답 형식이 올바르지 않습니다.');
  }

  const byDate = new Map<string, number>();
  for (const item of (parsed as { observations: unknown[] }).observations) {
    if (!item || typeof item !== 'object') continue;
    const rawDate = typeof (item as { date?: unknown }).date === 'string'
      ? (item as { date: string }).date.trim()
      : '';
    const rawVal = typeof (item as { value?: unknown }).value === 'string'
      ? (item as { value: string }).value.trim()
      : typeof (item as { value?: unknown }).value === 'number'
        ? String((item as { value: number }).value)
        : '';

    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;
    if (!rawVal || rawVal === '.' || !STRICT_FINITE_NUMBER_RE.test(rawVal)) continue;

    const compactYmd = rawDate.replaceAll('-', '');
    if (compactYmd < MIN_MACRO_SERIES_FROM_YMD || compactYmd > maxAllowedYmd) continue;
    if (!marketDate.safeParse(compactYmd).success) continue;

    const numericVal = Number(rawVal);
    if (!Number.isFinite(numericVal)) continue;
    byDate.set(compactYmd, numericVal);
  }

  const observations = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, value]) => ({ date, value }));

  if (observations.length === 0) {
    throw new MacroUpstreamSafeError('외부 지표의 유효 관측치가 없습니다.');
  }
  return observations;
}

/**
 * CBOE 공식 VIX 일별 역사 CSV(`DATE,OPEN,HIGH,LOW,CLOSE`)를 파싱·검증한다.
 * - `DATE`는 `MM/DD/YYYY`(및 방어적으로 `YYYY-MM-DD`)를 허용하며, 종가 `CLOSE`를 추출한다.
 * - 결측·비숫자·`19000101` 미만·비실재 달력일·`maxAllowedYmd` 초과 행은 제외한다.
 */
export function parseCboeVixCsv(
  rawCsv: string,
  maxAllowedYmd: string,
): MacroObservation[] {
  const cleaned = rawCsv.replace(/^\uFEFF/, '').trim();
  if (!cleaned || /<!doctype\s+html|<html\b/i.test(cleaned)) {
    throw new MacroUpstreamSafeError('외부 지표 CSV 응답 형식이 올바르지 않습니다.');
  }

  const lines = cleaned.split(/\r?\n/);
  const headerCols = splitCsvRow(lines[0] ?? '').map(col => col.trim().toUpperCase());
  const dateIdx = headerCols.indexOf('DATE');
  const closeIdx = headerCols.indexOf('CLOSE');
  if (dateIdx < 0 || closeIdx < 0) {
    throw new MacroUpstreamSafeError('외부 지표 CSV 헤더 형식이 올바르지 않습니다.');
  }

  const byDate = new Map<string, number>();
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const cols = splitCsvRow(line);
    if (cols.length <= Math.max(dateIdx, closeIdx)) continue;

    const rawDate = cols[dateIdx]?.trim() ?? '';
    const rawVal = cols[closeIdx]?.trim() ?? '';
    let compactYmd = '';
    const usMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(rawDate);
    if (usMatch) {
      compactYmd = `${usMatch[3]}${usMatch[1]}${usMatch[2]}`;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      compactYmd = rawDate.replaceAll('-', '');
    } else {
      continue;
    }

    if (compactYmd < MIN_MACRO_SERIES_FROM_YMD || compactYmd > maxAllowedYmd) continue;
    if (!marketDate.safeParse(compactYmd).success) continue;
    if (!rawVal || rawVal === '.' || rawVal.toUpperCase() === 'ND' || !STRICT_FINITE_NUMBER_RE.test(rawVal)) {
      continue;
    }

    const numericVal = Number(rawVal);
    if (!Number.isFinite(numericVal)) continue;
    byDate.set(compactYmd, numericVal);
  }

  const observations = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, value]) => ({ date, value }));

  if (observations.length === 0) {
    throw new MacroUpstreamSafeError('외부 지표의 유효 관측치가 없습니다.');
  }
  return observations;
}

/**
 * 미 연준 H.15 DDP 공식 CSV에서 10년물 국채 금리(`RIFLGFCY10_N.B`) 열을 식별·파싱한다.
 * - `"Time Period"` 헤더 행에서 `RIFLGFCY10_N.B`(또는 `H15/H15/RIFLGFCY10_N.B`) 열을 정확히 찾아 파싱한다.
 * - `ND`·빈 값·비숫자·`19000101` 미만·비실재 달력일·`maxAllowedYmd` 초과 행은 제외한다.
 */
export function parseFedH15Dgs10Csv(
  rawCsv: string,
  maxAllowedYmd: string,
): MacroObservation[] {
  const cleaned = rawCsv.replace(/^\uFEFF/, '').trim();
  if (!cleaned || /<!doctype\s+html|<html\b/i.test(cleaned)) {
    throw new MacroUpstreamSafeError('외부 지표 CSV 응답 형식이 올바르지 않습니다.');
  }

  const lines = cleaned.split(/\r?\n/);
  let dataStartIdx = -1;
  let targetColIdx = -1;

  for (let i = 0; i < Math.min(lines.length, 20); i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const cols = splitCsvRow(line).map(col => col.trim());
    if (cols[0] === 'Time Period') {
      const idx = cols.findIndex(
        col => col === FED_H15_DGS10_COLUMN_ID || col.endsWith(`/${FED_H15_DGS10_COLUMN_ID}`),
      );
      if (idx > 0) {
        targetColIdx = idx;
        dataStartIdx = i + 1;
        break;
      }
    }
  }

  if (dataStartIdx < 0 || targetColIdx <= 0) {
    throw new MacroUpstreamSafeError('외부 지표 CSV 헤더 형식이 올바르지 않습니다.');
  }

  const byDate = new Map<string, number>();
  for (let i = dataStartIdx; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const cols = splitCsvRow(line);
    if (cols.length <= targetColIdx) continue;

    const rawDate = cols[0]?.trim() ?? '';
    const rawVal = cols[targetColIdx]?.trim() ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;

    const upperVal = rawVal.toUpperCase();
    if (
      !rawVal ||
      upperVal === 'ND' ||
      upperVal === 'NA' ||
      rawVal === '.' ||
      !STRICT_FINITE_NUMBER_RE.test(rawVal)
    ) {
      continue;
    }

    const compactYmd = rawDate.replaceAll('-', '');
    if (compactYmd < MIN_MACRO_SERIES_FROM_YMD || compactYmd > maxAllowedYmd) continue;
    if (!marketDate.safeParse(compactYmd).success) continue;

    const numericVal = Number(rawVal);
    if (!Number.isFinite(numericVal)) continue;
    byDate.set(compactYmd, numericVal);
  }

  const observations = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, value]) => ({ date, value }));

  if (observations.length === 0) {
    throw new MacroUpstreamSafeError('외부 지표의 유효 관측치가 없습니다.');
  }
  return observations;
}

/** 정렬된 관측 배열에서 `[fromYmd, toYmd]` 구간만 새 배열로 슬라이싱해 반환한다(캐시 불변성 유지). */
function sliceObservationsInRange(
  observations: readonly MacroObservation[],
  fromYmd: string,
  toYmd: string,
): MacroObservation[] {
  let lo = 0;
  let hi = observations.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (observations[mid].date < fromYmd) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const result: MacroObservation[] = [];
  for (let i = lo; i < observations.length; i++) {
    const obs = observations[i];
    if (obs.date > toYmd) break;
    result.push({ date: obs.date, value: obs.value });
  }
  return result;
}

/** AbortSignal을 존중하는 기본 비동기 대기 헬퍼. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new MacroUpstreamSafeError('외부 지표 조회가 중단되었습니다.'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MacroUpstreamSafeError('외부 지표 조회가 중단되었습니다.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 글로벌 거시·변동성·금리 4종 화이트리스트 읽기 전용 브리지 서비스.
 * - `FRED_API_KEY` 설정 시 공식 FRED JSON API(`api.stlouisfed.org`)를 1차 주 경로로 사용한다.
 * - 키 미설정 또는 FRED API 실패 시 `VIXCLS`(CBOE 공식 CSV), `DGS10`(연준 H.15 공식 CSV),
 *   `SP500`/`NASDAQCOM`(직렬화된 `fredgraph.csv` + 제한적 백오프 재시도)으로 공식 폴백한다.
 * - `*.stlouisfed.org` 요청은 동시 버스트를 피하기 위해 직렬 큐를 통과하며, `single-flight` 중복 제거와
 *   15분 신선 캐시 + 24시간 stale 스냅샷 폴백(콜드 스타트 실패 비캐시)을 제공한다.
 */
export class MacroHistoryService {
  private readonly transport: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly queryTimeoutMs: number;
  private readonly csvMaxBytes: number;
  private readonly hasExplicitMaxBytes: boolean;
  private readonly jsonMaxBytes: number;
  private readonly cacheTtlMs: number;
  private readonly staleTtlMs: number;
  private readonly fredApiKey: string;
  private readonly retryDelaysMs: readonly number[];
  private readonly stLouisFedSpacingMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly cache = new Map<string, CachedMacroBucket>();
  private readonly inFlight = new Map<string, InFlightBucketJob>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly shutdownController = new AbortController();
  private stLouisFedTail: Promise<void> = Promise.resolve();
  private stLouisFedHasCompletedOnce = false;
  private closed = false;

  constructor(options: MacroHistoryServiceOptions = {}) {
    this.transport = options.transport ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? MACRO_SERIES_TIMEOUT_MS;
    this.queryTimeoutMs =
      options.queryTimeoutMs ?? Math.max(this.timeoutMs, MACRO_QUERY_TIMEOUT_MS);
    this.hasExplicitMaxBytes = options.maxBytes !== undefined;
    this.csvMaxBytes = options.maxBytes ?? MACRO_SERIES_MAX_BYTES;
    this.jsonMaxBytes =
      options.jsonMaxBytes ??
      (options.maxBytes !== undefined ? options.maxBytes : MACRO_SERIES_JSON_MAX_BYTES);
    this.cacheTtlMs = options.cacheTtlMs ?? MACRO_CACHE_TTL_MS;
    this.staleTtlMs = options.staleTtlMs ?? MACRO_STALE_FALLBACK_TTL_MS;
    this.fredApiKey = normalizeFredApiKey(options.fredApiKey);
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_FRED_CSV_RETRY_DELAYS_MS;
    this.stLouisFedSpacingMs = options.stLouisFedSpacingMs ?? DEFAULT_STLOUISFED_SPACING_MS;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** 서버 기준 서울 일자(`'YYYYMMDD'`)를 반환한다. */
  currentServerTodayYmd(): string {
    return seoulDay(this.now()).replaceAll('-', '');
  }

  /** 테스트 및 진단을 위한 현재 캐시 엔트리 수를 반환한다. */
  cacheSize(): number {
    return this.cache.size;
  }

  /** 서버 종료 시 인플라이트 외부 요청 및 대기 슬립을 즉시 취소한다(멱등). */
  close(): void {
    this.closed = true;
    try {
      this.shutdownController.abort();
    } catch {
      /* ignore abort propagation errors on shutdown */
    }
    for (const controller of this.activeControllers) {
      try {
        controller.abort();
      } catch {
        /* ignore abort propagation errors on shutdown */
      }
    }
    this.activeControllers.clear();
  }

  /** `URLSearchParams`를 검증하고 요청된 시리즈들의 슬라이싱 결과를 반환한다. */
  async queryFromSearchParams(searchParams: URLSearchParams): Promise<MacroSeriesResponse> {
    const todayYmd = this.currentServerTodayYmd();
    const query = parseMacroSeriesSearchParams(searchParams, todayYmd);
    return this.query(query);
  }

  /** 검증된 `MacroSeriesQueryInput`에 대해 시리즈별 그레이스풀 응답을 반환한다. */
  async query(input: MacroSeriesQueryInput): Promise<MacroSeriesResponse> {
    const nowMs = this.now();
    const todayYmd = seoulDay(nowMs).replaceAll('-', '');
    const maxAllowedYmd = addDays(todayYmd, 1);
    if (
      input.from < MIN_MACRO_SERIES_FROM_YMD ||
      input.to < MIN_MACRO_SERIES_FROM_YMD
    ) {
      throw new MacroQueryValidationError(
        `조회 시작일(from)과 종료일(to)은 ${MIN_MACRO_SERIES_FROM_YMD} 이후여야 합니다.`,
      );
    }
    if (input.to > maxAllowedYmd) {
      throw new MacroQueryValidationError(
        '조회 종료일(to)은 서버 기준 오늘 + 1일을 초과할 수 없습니다.',
      );
    }

    const queryDeadlineMs = Date.now() + this.queryTimeoutMs;
    const items = await Promise.all(
      input.series.map(seriesId =>
        this.fetchOrSliceSeries(
          seriesId,
          input.from,
          input.to,
          todayYmd,
          maxAllowedYmd,
          queryDeadlineMs,
        ),
      ),
    );

    const seriesMap: Partial<Record<MacroSeriesId, MacroSeriesItemResult>> = {};
    for (const item of items) {
      seriesMap[item.id] = item;
    }

    return {
      from: input.from,
      to: input.to,
      requestedAt: new Date(this.now()).toISOString(),
      series: seriesMap,
    };
  }

  private putCacheBounded(key: string, entry: CachedMacroBucket): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    while (this.cache.size >= MAX_MACRO_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, entry);
  }

  private async fetchOrSliceSeries(
    seriesId: MacroSeriesId,
    fromYmd: string,
    toYmd: string,
    todayYmd: string,
    maxAllowedYmd: string,
    queryDeadlineMs: number,
  ): Promise<MacroSeriesItemResult> {
    const meta = MACRO_SERIES_META[seriesId];
    const nowMs = this.now();

    if (this.closed) {
      return {
        id: seriesId,
        name: meta.name,
        ok: false,
        observations: [],
        error: '서버가 종료 중이라 외부 지표 조회를 중단했습니다.',
        fetchedAt: new Date(nowMs).toISOString(),
      };
    }

    const { bucketKind, desiredBucketFromYmd, effectiveRequiredFromYmd } = resolveMacroBucketPlan(
      fromYmd,
      todayYmd,
    );
    const bucketKey = `${seriesId}:${bucketKind}`;

    // 1) 유효한 신선 인메모리 버킷 캐시 히트 검사 및 stale 후보 보존
    let staleCandidate: CachedMacroBucket | undefined;
    const existing = this.cache.get(bucketKey);
    if (existing) {
      if (nowMs < existing.expiresAtMs && existing.bucketFromYmd <= effectiveRequiredFromYmd) {
        return {
          id: seriesId,
          name: meta.name,
          ok: true,
          observations: sliceObservationsInRange(existing.observations, fromYmd, toYmd),
          fetchedAt: existing.fetchedAt,
          cached: true,
        };
      }
      if (nowMs >= existing.expiresAtMs) {
        if (this.staleTtlMs > 0 && nowMs < existing.staleUntilMs) {
          staleCandidate = existing;
        } else {
          this.cache.delete(bucketKey);
        }
      }
    }

    // 2) single-flight 진행 중 요청 합류 또는 신규 외부 수집 (전체 조회 예산 준수)
    try {
      const { bucket, fromCache } = await this.acquireBucketSingleFlight(
        seriesId,
        bucketKind,
        bucketKey,
        desiredBucketFromYmd,
        effectiveRequiredFromYmd,
        maxAllowedYmd,
        queryDeadlineMs,
      );
      return {
        id: seriesId,
        name: meta.name,
        ok: true,
        observations: sliceObservationsInRange(bucket.observations, fromYmd, toYmd),
        fetchedAt: bucket.fetchedAt,
        cached: fromCache,
      };
    } catch (err) {
      // 3) 신선 TTL 만료 후 재조회 실패 시, 안전 보관 창(기본 24h) 내 직전 성공 버킷으로 그레이스풀 방어
      //    콜드 스타트 실패(직전 성공 없음) 또는 보관 창 만료 시에는 실패를 캐시하지 않고 그대로 오류 반환.
      const fallbackNowMs = this.now();
      const latestStale = staleCandidate ?? this.cache.get(bucketKey);
      if (
        !this.closed &&
        this.staleTtlMs > 0 &&
        latestStale &&
        fallbackNowMs < latestStale.staleUntilMs &&
        latestStale.bucketFromYmd <= effectiveRequiredFromYmd
      ) {
        return {
          id: seriesId,
          name: meta.name,
          ok: true,
          observations: sliceObservationsInRange(latestStale.observations, fromYmd, toYmd),
          fetchedAt: latestStale.fetchedAt,
          cached: true,
        };
      }
      if (latestStale && fallbackNowMs >= latestStale.staleUntilMs) {
        this.cache.delete(bucketKey);
      }

      const safeMessage =
        err instanceof MacroUpstreamSafeError
          ? err.publicMessage
          : '외부 지표 서버 응답 확인에 실패했습니다.';
      return {
        id: seriesId,
        name: meta.name,
        ok: false,
        observations: [],
        error: safeMessage,
        fetchedAt: new Date(fallbackNowMs).toISOString(),
      };
    }
  }

  /** 주어진 마감 시각(`deadlineMs`)을 초과하면 즉시 타임아웃 예외로 반환한다. */
  private async raceWithDeadline<T>(promise: Promise<T>, deadlineMs: number): Promise<T> {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadlinePromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true));
      }, remainingMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([promise, deadlinePromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 마감 시각 초과 또는 서버 종료 시 내부 대기 타이머·리스너를 즉시 정리하는 안전 sleep. */
  private async sleepWithDeadline(ms: number, deadlineBox: DeadlineBox): Promise<void> {
    if (ms <= 0) return;
    const remainingMs = deadlineBox.value - Date.now();
    if (remainingMs <= 0) {
      throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true);
    }
    const localController = new AbortController();
    const onShutdown = () => localController.abort();
    if (this.shutdownController.signal.aborted) {
      localController.abort();
    } else {
      this.shutdownController.signal.addEventListener('abort', onShutdown, { once: true });
    }
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineExpired = false;
    const deadlinePromise = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        deadlineExpired = true;
        localController.abort();
        reject(new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true));
      }, remainingMs);
      deadlineTimer.unref?.();
    });
    try {
      await Promise.race([this.sleep(ms, localController.signal), deadlinePromise]);
    } catch (err) {
      if (deadlineExpired) {
        throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true);
      }
      throw err;
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      localController.abort();
      this.shutdownController.signal.removeEventListener('abort', onShutdown);
    }
  }

  private async acquireBucketSingleFlight(
    seriesId: MacroSeriesId,
    bucketKind: 'default' | 'extended',
    bucketKey: string,
    desiredBucketFromYmd: string,
    requiredFromYmd: string,
    maxAllowedYmd: string,
    queryDeadlineMs: number,
  ): Promise<{ bucket: CachedMacroBucket; fromCache: boolean }> {
    const clampedDesiredFromYmd = clampMacroBucketFromYmd(desiredBucketFromYmd);
    const clampedRequiredFromYmd = clampMacroBucketFromYmd(requiredFromYmd);
    let reacquireCount = 0;

    for (;;) {
      const cached = this.cache.get(bucketKey);
      if (
        cached &&
        this.now() < cached.expiresAtMs &&
        cached.bucketFromYmd <= clampedRequiredFromYmd
      ) {
        return { bucket: cached, fromCache: true };
      }

      const running = this.inFlight.get(bucketKey);
      if (running) {
        if (running.bucketFromYmd <= clampedRequiredFromYmd) {
          // 후행 호출의 예산이 더 길면 공유 작업의 업스트림 마감을 확장해 선행 마감이 진행 중 공식 CSV를 끊지 않도록 보호한다.
          if (queryDeadlineMs > running.deadlineBox.value) {
            running.deadlineBox.value = queryDeadlineMs;
          }
          try {
            const joined = await this.raceWithDeadline(running.promise, queryDeadlineMs);
            return { bucket: joined, fromCache: false };
          } catch (joinedErr) {
            // 선행 작업이 더 이른 선행 마감으로 시간 초과 실패했더라도 후행 호출의 자체 예산이 남아 있으면
            // 중복 억제를 유지한 채 새 single-flight 작업을 최대 1회 재획득한다.
            const isLeaderTimeout =
              joinedErr instanceof MacroUpstreamSafeError && joinedErr.timedOut;
            if (
              !this.closed &&
              reacquireCount < 1 &&
              isLeaderTimeout &&
              running.initialDeadlineMs < queryDeadlineMs &&
              queryDeadlineMs - Date.now() > 0
            ) {
              reacquireCount += 1;
              await this.raceWithDeadline(
                running.promise.catch(() => undefined),
                queryDeadlineMs,
              );
              if (this.inFlight.get(bucketKey) === running) {
                this.inFlight.delete(bucketKey);
              }
              continue;
            }
            throw joinedErr;
          }
        }
        await this.raceWithDeadline(
          running.promise.catch(() => undefined),
          queryDeadlineMs,
        );
        continue;
      }

      const deadlineBox: DeadlineBox = { value: queryDeadlineMs };
      const rawPromise = this.fetchBucketFromUpstream(
        seriesId,
        bucketKind,
        clampedDesiredFromYmd,
        maxAllowedYmd,
        deadlineBox,
      ).then(entry => {
        // 오직 정상 검증·파싱 완료(유효 행 >= 1)된 응답만 캐시에 저장
        this.putCacheBounded(bucketKey, entry);
        return entry;
      });

      let job!: InFlightBucketJob;
      const promise = rawPromise.finally(() => {
        if (this.inFlight.get(bucketKey) === job) {
          this.inFlight.delete(bucketKey);
        }
      });
      // 선행 호출 조기 타임아웃 시 unhandled rejection 방지
      void promise.catch(() => undefined);

      job = {
        bucketFromYmd: clampedDesiredFromYmd,
        initialDeadlineMs: queryDeadlineMs,
        deadlineBox,
        promise,
      };
      this.inFlight.set(bucketKey, job);

      const fetched = await this.raceWithDeadline(promise, queryDeadlineMs);
      return { bucket: fetched, fromCache: false };
    }
  }

  /**
   * `*.stlouisfed.org` 요청을 직렬 큐로 통과시켜 Akamai 동시 버스트 차단을 예방한다.
   * 선행 작업 대기와 호출 간 간격 모두 호출자의 `deadlineBox` 예산을 초과하면 즉시 중단한다.
   */
  private async runSerializedStLouisFed<T>(
    task: () => Promise<T>,
    deadlineBox: DeadlineBox,
  ): Promise<T> {
    if (deadlineBox.value - Date.now() <= 0) {
      throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true);
    }

    const prev = this.stLouisFedTail;
    let release!: () => void;
    let released = false;
    const releaseOnce = () => {
      if (!released) {
        released = true;
        release();
      }
    };
    this.stLouisFedTail = new Promise<void>(resolve => {
      release = resolve;
    });

    // 선행 큐 대기가 마감 시각을 초과하면 즉시 포기하고, 선행이 끝날 때 자신의 슬롯도 깔끔히 해제한다.
    let timedOutWaiting = false;
    try {
      await this.raceWithDeadline(
        prev.catch(() => undefined),
        deadlineBox.value,
      );
    } catch (err) {
      timedOutWaiting = true;
      void prev.catch(() => undefined).finally(releaseOnce);
      throw err;
    }

    try {
      if (this.closed) {
        throw new MacroUpstreamSafeError('서버가 종료 중이라 외부 지표 조회를 중단했습니다.');
      }
      if (this.stLouisFedHasCompletedOnce && this.stLouisFedSpacingMs > 0) {
        await this.sleepWithDeadline(this.stLouisFedSpacingMs, deadlineBox);
      }
      if (this.closed) {
        throw new MacroUpstreamSafeError('서버가 종료 중이라 외부 지표 조회를 중단했습니다.');
      }
      if (deadlineBox.value - Date.now() <= 0) {
        throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true);
      }
      return await task();
    } finally {
      if (!timedOutWaiting) {
        this.stLouisFedHasCompletedOnce = true;
        releaseOnce();
      }
    }
  }

  /**
   * 고정 Origin·리다이렉트 차단·엄격한 Content-Type·바이트 상한·예산 클램핑 타임아웃을 강제하는 단일 업스트림 요청 실행기.
   * 후행 호출이 `deadlineBox`를 연장한 경우 단일 시도 상한(`this.timeoutMs`) 내에서 진행 중 요청을 중단하지 않고 완료한다.
   */
  private async fetchTextStrictly(params: {
    url: string;
    expectedOrigin: string;
    expectedPathname: string;
    maxBytes: number;
    deadlineBox: DeadlineBox;
    expectJson?: boolean;
  }): Promise<string> {
    if (this.closed) {
      throw new MacroUpstreamSafeError('서버가 종료 중이라 외부 지표 조회를 중단했습니다.');
    }

    const attemptStartMs = Date.now();
    const attemptCapMs = attemptStartMs + this.timeoutMs;
    const initialWaitMs = Math.min(attemptCapMs, params.deadlineBox.value) - attemptStartMs;
    if (initialWaitMs <= 0) {
      throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true);
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      const armTimer = (waitMs: number) => {
        timer = setTimeout(() => {
          const nextWaitMs = Math.min(attemptCapMs, params.deadlineBox.value) - Date.now();
          if (nextWaitMs > 0) {
            armTimer(nextWaitMs);
            return;
          }
          controller.abort();
          reject(new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', true, true));
        }, waitMs);
        timer.unref?.();
      };
      armTimer(initialWaitMs);
    });

    try {
      let response: Response;
      try {
        response = await Promise.race([
          this.transport(params.url, { redirect: 'error', signal: controller.signal }),
          timeoutPromise,
        ]);
      } catch (err) {
        if (err instanceof MacroUpstreamSafeError) throw err;
        if (isFetchRedirectRejectionError(err)) {
          throw new MacroUpstreamSafeError('외부 지표 출처 검증에 실패했습니다.', false);
        }
        if (controller.signal.aborted) {
          throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', true, true);
        }
        throw new MacroUpstreamSafeError(
          '외부 지표 서버 연결 또는 출처 검증에 실패했습니다.',
          true,
        );
      }

      if (
        response.redirected ||
        (response.status >= 300 && response.status < 400) ||
        response.headers.has('location')
      ) {
        void response.body?.cancel().catch(() => {});
        throw new MacroUpstreamSafeError('외부 지표 출처 검증에 실패했습니다.', false);
      }

      assertAllowedResponseOriginAndPath(
        response.url,
        params.expectedOrigin,
        params.expectedPathname,
      );

      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const retryable =
          response.status === 403 || response.status === 429 || response.status >= 500;
        throw new MacroUpstreamSafeError('외부 지표 서버 응답 확인에 실패했습니다.', retryable);
      }

      const contentTypeHeader = response.headers.get('content-type');
      if (params.expectJson) {
        if (!isAllowedJsonMediaType(contentTypeHeader)) {
          void response.body?.cancel().catch(() => {});
          throw new MacroUpstreamSafeError('외부 지표 JSON 응답 형식이 올바르지 않습니다.', false);
        }
      } else if (!isAllowedCsvMediaType(contentTypeHeader)) {
        void response.body?.cancel().catch(() => {});
        throw new MacroUpstreamSafeError('외부 지표 CSV 응답 형식이 올바르지 않습니다.', false);
      }

      if (!response.body) {
        throw new MacroUpstreamSafeError(
          params.expectJson
            ? '외부 지표 JSON 응답 본문을 읽지 못했습니다.'
            : '외부 지표 CSV 응답 본문을 읽지 못했습니다.',
          false,
        );
      }

      reader = response.body.getReader();
      return await Promise.race([
        readStreamWithByteCap(reader, params.maxBytes, controller.signal),
        timeoutPromise,
      ]);
    } catch (err) {
      void reader?.cancel().catch(() => {});
      if (err instanceof MacroUpstreamSafeError) {
        throw err;
      }
      if (isFetchRedirectRejectionError(err)) {
        throw new MacroUpstreamSafeError('외부 지표 출처 검증에 실패했습니다.', false);
      }
      if (controller.signal.aborted) {
        throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', true, true);
      }
      throw new MacroUpstreamSafeError('외부 지표 서버 응답 확인에 실패했습니다.', true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      try {
        reader?.releaseLock();
      } catch {
        /* ignore lock release after cancel */
      }
      this.activeControllers.delete(controller);
    }
  }

  private async fetchFromFredJsonApi(
    seriesId: MacroSeriesId,
    bucketFromYmd: string,
    maxAllowedYmd: string,
    deadlineBox: DeadlineBox,
  ): Promise<MacroObservation[]> {
    const url = buildFixedFredApiUrl(seriesId, bucketFromYmd, this.fredApiKey);
    const jsonText = await this.runSerializedStLouisFed(
      () =>
        this.fetchTextStrictly({
          url,
          expectedOrigin: FRED_API_FIXED_ORIGIN,
          expectedPathname: FRED_API_OBSERVATIONS_PATH,
          maxBytes: this.jsonMaxBytes,
          deadlineBox,
          expectJson: true,
        }),
      deadlineBox,
    );
    return parseFredJsonObservations(jsonText, maxAllowedYmd);
  }

  private async fetchFromCboeVixCsv(
    maxAllowedYmd: string,
    deadlineBox: DeadlineBox,
  ): Promise<MacroObservation[]> {
    const maxBytes = this.hasExplicitMaxBytes ? this.csvMaxBytes : MACRO_SERIES_CBOE_MAX_BYTES;
    const csvText = await this.fetchTextStrictly({
      url: buildFixedCboeVixCsvUrl(),
      expectedOrigin: CBOE_VIX_FIXED_ORIGIN,
      expectedPathname: CBOE_VIX_CSV_PATH,
      maxBytes,
      deadlineBox,
    });
    return parseCboeVixCsv(csvText, maxAllowedYmd);
  }

  private async fetchFromFedH15Dgs10Csv(
    bucketKind: 'default' | 'extended',
    maxAllowedYmd: string,
    deadlineBox: DeadlineBox,
  ): Promise<MacroObservation[]> {
    const maxBytes = this.hasExplicitMaxBytes
      ? this.csvMaxBytes
      : bucketKind === 'extended'
        ? MACRO_SERIES_JSON_MAX_BYTES
        : MACRO_SERIES_MAX_BYTES;
    const csvText = await this.fetchTextStrictly({
      url: buildFixedFedH15Dgs10CsvUrl(bucketKind),
      expectedOrigin: FED_H15_FIXED_ORIGIN,
      expectedPathname: FED_H15_CSV_PATH,
      maxBytes,
      deadlineBox,
    });
    return parseFedH15Dgs10Csv(csvText, maxAllowedYmd);
  }

  private async fetchFromFredCsvWithRetry(
    seriesId: MacroSeriesId,
    bucketFromYmd: string,
    maxAllowedYmd: string,
    deadlineBox: DeadlineBox,
  ): Promise<MacroObservation[]> {
    const url = buildFixedFredCsvUrl(seriesId, bucketFromYmd);
    const maxAttempts = 1 + this.retryDelaysMs.length;
    let lastErr: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (deadlineBox.value - Date.now() <= 0) {
        throw lastErr instanceof Error
          ? lastErr
          : new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true);
      }
      if (attempt > 0) {
        const delayMs = this.retryDelaysMs[attempt - 1] ?? 0;
        if (delayMs > 0) {
          if (deadlineBox.value - Date.now() <= delayMs) {
            throw lastErr instanceof Error
              ? lastErr
              : new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.', false, true);
          }
          await this.sleepWithDeadline(delayMs, deadlineBox);
        }
      }
      try {
        const csvText = await this.runSerializedStLouisFed(
          () =>
            this.fetchTextStrictly({
              url,
              expectedOrigin: FRED_FIXED_ORIGIN,
              expectedPathname: FRED_FIXED_CSV_PATH,
              maxBytes: this.csvMaxBytes,
              deadlineBox,
            }),
          deadlineBox,
        );
        return parseFredCsv(csvText, seriesId, maxAllowedYmd);
      } catch (err) {
        lastErr = err;
        const isRetryable = err instanceof MacroUpstreamSafeError && err.retryable;
        if (
          !isRetryable ||
          this.closed ||
          attempt + 1 >= maxAttempts ||
          deadlineBox.value - Date.now() <= 0
        ) {
          throw err;
        }
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new MacroUpstreamSafeError('외부 지표 서버 응답 확인에 실패했습니다.');
  }

  private async fetchKeylessFallback(
    seriesId: MacroSeriesId,
    bucketKind: 'default' | 'extended',
    bucketFromYmd: string,
    maxAllowedYmd: string,
    deadlineBox: DeadlineBox,
  ): Promise<MacroObservation[]> {
    if (seriesId === 'VIXCLS') {
      return this.fetchFromCboeVixCsv(maxAllowedYmd, deadlineBox);
    }
    if (seriesId === 'DGS10') {
      return this.fetchFromFedH15Dgs10Csv(bucketKind, maxAllowedYmd, deadlineBox);
    }
    return this.fetchFromFredCsvWithRetry(seriesId, bucketFromYmd, maxAllowedYmd, deadlineBox);
  }

  private async fetchBucketFromUpstream(
    seriesId: MacroSeriesId,
    bucketKind: 'default' | 'extended',
    bucketFromYmd: string,
    maxAllowedYmd: string,
    deadlineBox: DeadlineBox,
  ): Promise<CachedMacroBucket> {
    let observations: MacroObservation[];

    if (this.fredApiKey) {
      // 독립 무인증 공식 원천(CBOE·연준 H.15)이 있는 시리즈는 FRED 지연 시에도 폴백 실행 여유를 예약한다.
      const hasIndependentOfficialFallback = seriesId === 'VIXCLS' || seriesId === 'DGS10';
      const remainingTotalMs = Math.max(0, deadlineBox.value - Date.now());
      const fallbackReserveMs = hasIndependentOfficialFallback
        ? Math.min(MACRO_FALLBACK_RESERVE_MAX_MS, Math.floor(remainingTotalMs * 0.35))
        : 0;
      const primaryDeadlineBox: DeadlineBox =
        fallbackReserveMs > 0
          ? { value: deadlineBox.value - fallbackReserveMs }
          : deadlineBox;

      try {
        observations = await this.fetchFromFredJsonApi(
          seriesId,
          bucketFromYmd,
          maxAllowedYmd,
          primaryDeadlineBox,
        );
      } catch (primaryErr) {
        if (this.closed || deadlineBox.value - Date.now() <= 0) throw primaryErr;
        try {
          observations = await this.fetchKeylessFallback(
            seriesId,
            bucketKind,
            bucketFromYmd,
            maxAllowedYmd,
            deadlineBox,
          );
        } catch (fallbackErr) {
          if (fallbackErr instanceof MacroUpstreamSafeError && fallbackErr.timedOut) {
            throw fallbackErr;
          }
          throw primaryErr;
        }
      }
    } else {
      observations = await this.fetchKeylessFallback(
        seriesId,
        bucketKind,
        bucketFromYmd,
        maxAllowedYmd,
        deadlineBox,
      );
    }

    const completedMs = this.now();
    return {
      seriesId,
      bucketKind,
      bucketFromYmd,
      observations,
      fetchedAt: new Date(completedMs).toISOString(),
      expiresAtMs: completedMs + this.cacheTtlMs,
      staleUntilMs: completedMs + Math.max(this.cacheTtlMs, this.staleTtlMs),
    };
  }
}
