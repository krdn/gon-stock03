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

/** FRED 공식 고정 Origin 및 CSV 엔드포인트 경로 (임의 호스트·경로 주입 차단). */
export const FRED_FIXED_ORIGIN = 'https://fred.stlouisfed.org';
export const FRED_FIXED_CSV_PATH = '/graph/fredgraph.csv';

/** 시리즈당 네트워크 타임아웃 (`8,000ms`). */
export const MACRO_SERIES_TIMEOUT_MS = 8_000;
/** 시리즈당 스트리밍 누적 바이트 하드 상한 (`512 KiB`). */
export const MACRO_SERIES_MAX_BYTES = 512 * 1024;
/** 정상 파싱된 버킷 인메모리 캐시 TTL (`15분`). */
export const MACRO_CACHE_TTL_MS = 15 * 60 * 1000;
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

const STRICT_FINITE_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

/** 외부 URL·스택을 절대 포함하지 않는 공개 안전 오류. */
class MacroUpstreamSafeError extends Error {
  constructor(readonly publicMessage: string) {
    super(publicMessage);
    this.name = 'MacroUpstreamSafeError';
  }
}

interface CachedMacroBucket {
  seriesId: MacroSeriesId;
  bucketKind: 'default' | 'extended';
  bucketFromYmd: string;
  observations: readonly MacroObservation[];
  fetchedAt: string;
  expiresAtMs: number;
}

interface InFlightBucketJob {
  bucketFromYmd: string;
  promise: Promise<CachedMacroBucket>;
}

export interface MacroHistoryServiceOptions {
  transport?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxBytes?: number;
  cacheTtlMs?: number;
}

/** `'YYYYMMDD'`를 `'YYYY-MM-DD'`로 변환한다. */
function ymdToIso(ymd: string): string {
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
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
 * 응답 최종 URL이 존재하는 경우 정확히 `https://fred.stlouisfed.org/graph/fredgraph.csv`
 * 기본 HTTPS 포트·무자격증명 출처인지 재검증한다.
 */
function assertAllowedFredResponseOrigin(responseUrl: string): void {
  if (!responseUrl) return;
  if (!URL.canParse(responseUrl)) {
    throw new MacroUpstreamSafeError('외부 지표 출처 검증에 실패했습니다.');
  }
  const parsed = new URL(responseUrl);
  if (
    parsed.protocol !== 'https:' ||
    parsed.origin !== FRED_FIXED_ORIGIN ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== FRED_FIXED_CSV_PATH
  ) {
    throw new MacroUpstreamSafeError('외부 지표 출처 검증에 실패했습니다.');
  }
}

/**
 * `Content-Length`를 신뢰하지 않고 스트림 청크의 실제 누적 바이트를 세어
 * `maxBytes` (`512 KiB`) 초과 즉시 스트림을 취소하고 예외를 던진다.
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
      throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.');
    }
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MacroUpstreamSafeError(
          '외부 지표 응답 크기가 허용 상한(512KiB)을 초과했습니다.',
        );
      }
      chunks.push(value);
    }
  }

  return Buffer.concat(chunks).toString('utf8');
}

/**
 * FRED CSV 원문을 파싱·검증하여 오름차순 정렬된 관측 배열을 반환한다.
 * - `observation_date,<ID>` 및 `DATE,<ID>` 양쪽 헤더를 허용하며 `text/html`이나 타 헤더는 거부한다.
 * - 결측 표기(`'.'`, 빈 값, 비유한 수치), 비실재 달력일, 허용 미래 상한(`maxAllowedYmd`) 초과 행을 제거한다.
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
    if (!marketDate.safeParse(compactYmd).success) continue;
    if (compactYmd > maxAllowedYmd) continue;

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
  // 이진 탐색으로 하한 인덱스 탐색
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

/**
 * FRED 4종 화이트리스트 읽기 전용 브리지 서비스.
 * - 시리즈 단위 버킷 캐시(`15분` TTL, 최대 8엔트리)와 `single-flight` 동시 요청 합류를 제공한다.
 * - 실패 또는 유효 행 `0`건 응답은 절대 캐시하지 않아 다음 정상 응답에서 즉시 복구된다.
 */
export class MacroHistoryService {
  private readonly transport: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, CachedMacroBucket>();
  private readonly inFlight = new Map<string, InFlightBucketJob>();
  private readonly activeControllers = new Set<AbortController>();
  private closed = false;

  constructor(options: MacroHistoryServiceOptions = {}) {
    this.transport = options.transport ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? MACRO_SERIES_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? MACRO_SERIES_MAX_BYTES;
    this.cacheTtlMs = options.cacheTtlMs ?? MACRO_CACHE_TTL_MS;
  }

  /** 서버 기준 서울 일자(`'YYYYMMDD'`)를 반환한다. */
  currentServerTodayYmd(): string {
    return seoulDay(this.now()).replaceAll('-', '');
  }

  /** 테스트 및 진단을 위한 현재 캐시 엔트리 수를 반환한다. */
  cacheSize(): number {
    return this.cache.size;
  }

  /** 서버 종료 시 인플라이트 외부 요청을 즉시 취소한다(멱등). */
  close(): void {
    this.closed = true;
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

    const items = await Promise.all(
      input.series.map(seriesId =>
        this.fetchOrSliceSeries(seriesId, input.from, input.to, todayYmd, maxAllowedYmd),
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
    // 기존 동일 키 갱신 시 순서 최신화를 위해 먼저 삭제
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

    // 1) 유효한 인메모리 버킷 캐시 히트 검사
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
        this.cache.delete(bucketKey);
      }
    }

    // 2) single-flight 진행 중 요청 합류 또는 신규 외부 수집
    try {
      const { bucket, fromCache } = await this.acquireBucketSingleFlight(
        seriesId,
        bucketKind,
        bucketKey,
        desiredBucketFromYmd,
        effectiveRequiredFromYmd,
        maxAllowedYmd,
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
        fetchedAt: new Date(this.now()).toISOString(),
      };
    }
  }

  private async acquireBucketSingleFlight(
    seriesId: MacroSeriesId,
    bucketKind: 'default' | 'extended',
    bucketKey: string,
    desiredBucketFromYmd: string,
    requiredFromYmd: string,
    maxAllowedYmd: string,
  ): Promise<{ bucket: CachedMacroBucket; fromCache: boolean }> {
    const clampedDesiredFromYmd = clampMacroBucketFromYmd(desiredBucketFromYmd);
    const clampedRequiredFromYmd = clampMacroBucketFromYmd(requiredFromYmd);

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
          const joined = await running.promise;
          return { bucket: joined, fromCache: false };
        }
        // 자정 경계 등에서 선행 기본 버킷 시작일이 더 최신인 예외 케이스: 선행 정착 대기 후 루프 재확인
        await running.promise.catch(() => undefined);
        continue;
      }

      const promise = this.fetchBucketFromUpstream(
        seriesId,
        bucketKind,
        clampedDesiredFromYmd,
        maxAllowedYmd,
      ).then(entry => {
        // 오직 정상 검증·파싱 완료(유효 행 >= 1)된 응답만 15분 캐시에 저장
        this.putCacheBounded(bucketKey, entry);
        return entry;
      });

      const job: InFlightBucketJob = { bucketFromYmd: clampedDesiredFromYmd, promise };
      this.inFlight.set(bucketKey, job);
      try {
        const fetched = await promise;
        return { bucket: fetched, fromCache: false };
      } finally {
        if (this.inFlight.get(bucketKey) === job) {
          this.inFlight.delete(bucketKey);
        }
      }
    }
  }

  private async fetchBucketFromUpstream(
    seriesId: MacroSeriesId,
    bucketKind: 'default' | 'extended',
    bucketFromYmd: string,
    maxAllowedYmd: string,
  ): Promise<CachedMacroBucket> {
    const url = buildFixedFredCsvUrl(seriesId, bucketFromYmd);
    const controller = new AbortController();
    this.activeControllers.add(controller);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.'));
      }, this.timeoutMs);
      timer.unref?.();
    });

    try {
      let response: Response;
      try {
        response = await Promise.race([
          this.transport(url, { redirect: 'error', signal: controller.signal }),
          timeoutPromise,
        ]);
      } catch (err) {
        if (err instanceof MacroUpstreamSafeError) throw err;
        if (controller.signal.aborted) {
          throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.');
        }
        // fetch의 redirect: 'error'가 리다이렉트를 감지해 TypeError를 던진 경우 또는 네트워크 실패
        throw new MacroUpstreamSafeError('외부 지표 서버 연결 또는 출처 검증에 실패했습니다.');
      }

      if (
        response.redirected ||
        (response.status >= 300 && response.status < 400) ||
        response.headers.has('location')
      ) {
        void response.body?.cancel().catch(() => {});
        throw new MacroUpstreamSafeError('외부 지표 출처 검증에 실패했습니다.');
      }

      assertAllowedFredResponseOrigin(response.url);

      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new MacroUpstreamSafeError('외부 지표 서버 응답 확인에 실패했습니다.');
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('text/html')) {
        void response.body?.cancel().catch(() => {});
        throw new MacroUpstreamSafeError('외부 지표 CSV 응답 형식이 올바르지 않습니다.');
      }

      if (!response.body) {
        throw new MacroUpstreamSafeError('외부 지표 CSV 응답 본문을 읽지 못했습니다.');
      }

      reader = response.body.getReader();
      const csvText = await Promise.race([
        readStreamWithByteCap(reader, this.maxBytes, controller.signal),
        timeoutPromise,
      ]);

      const observations = parseFredCsv(csvText, seriesId, maxAllowedYmd);
      const completedMs = this.now();
      return {
        seriesId,
        bucketKind,
        bucketFromYmd,
        observations,
        fetchedAt: new Date(completedMs).toISOString(),
        expiresAtMs: completedMs + this.cacheTtlMs,
      };
    } catch (err) {
      void reader?.cancel().catch(() => {});
      if (err instanceof MacroUpstreamSafeError) {
        throw err;
      }
      if (controller.signal.aborted) {
        throw new MacroUpstreamSafeError('외부 지표 조회 시간이 초과되었습니다.');
      }
      throw new MacroUpstreamSafeError('외부 지표 서버 응답 확인에 실패했습니다.');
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
}
