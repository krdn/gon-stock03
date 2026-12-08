/**
 * 로컬 일봉 수집 백엔드 HTTP 클라이언트 및 단일 종목 수집기 (`scripts/sync-adjusted-daily/kis-client.ts`).
 * - 전체 `sync-adjusted-daily` 모듈군에서 유일한 `fetch` 호출 지점(최상위 `dailyApiRequest` 내부 1곳)을 격리 보유한다.
 * - 루프백 `baseUrl`, 허용 화이트리스트 경로, MIME essence 엄격 검증, `run.adjustment` Fail-Closed 검증을 강제한다.
 */
import { calendarSource } from '../../shared/krx-calendar.ts';
import type { DailyPrice, DailyRun } from '../../shared/market-data.ts';
import {
  assertAllowedDailyEndpoint,
  checkMidnightSafety,
  validateLoopbackDailyBaseUrl,
} from './cli-args.ts';
import {
  AbortSyncLoopError,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DailyApiClientError,
  SyncDailyCliError,
  UUID_RE,
  type ObservedDatasetSnapshot,
  type SingleDailyAdjustment,
} from './types.ts';

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CLOSED',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

function isConnectionFailure(err: unknown): boolean {
  let cursor: unknown = err;
  for (let depth = 0; depth < 4 && cursor && typeof cursor === 'object'; depth += 1) {
    const e = cursor as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (typeof e.code === 'string' && CONNECTION_ERROR_CODES.has(e.code)) {
      return true;
    }
    if (e.name === 'AbortError' || e.name === 'TimeoutError') {
      return true;
    }
    const msg = typeof e.message === 'string' ? e.message : '';
    if (
      /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|fetch failed|connect ECONN|terminated|premature close|socket hang up|other side closed/i.test(
        msg,
      )
    ) {
      return true;
    }
    cursor = e.cause;
  }
  return false;
}

/**
 * `Content-Type` 헤더의 첫 세미콜론(`;`) 앞 MIME essence만 추출해 JSON MIME 여부를 엄격 검사한다.
 * - `application/json` 또는 `*+json` 구조화 접미사만 허용하며 `text/plain; profile=application/json` 등을 거부한다.
 */
export function isJsonMimeContentType(headerValue: string | null | undefined): boolean {
  if (typeof headerValue !== 'string') return false;
  const semiIdx = headerValue.indexOf(';');
  const essence = (semiIdx === -1 ? headerValue : headerValue.slice(0, semiIdx))
    .trim()
    .toLowerCase();
  if (essence === 'application/json') return true;
  return /^[a-z0-9!#$&^_.-]+\/[a-z0-9!#$&^_.-]+\+json$/.test(essence);
}

/**
 * 장기 수정주가 수집 전용 단일 검증 HTTP 클라이언트 함수(모듈군 전체에서 유일한 `fetch` 호출 지점).
 * - 루프백 `baseUrl`, 허용 화이트리스트 경로, `redirect: 'error'`, 타임아웃, POST CSRF 헤더를 강제한다.
 * - 응답 본문 수신(`response.text()`)과 `JSON.parse()`를 엄격 분리해 본문 스트림 단절(`ECONNRESET` 등)을 연결 오류로 분류한다.
 */
export async function dailyApiRequest<T>(
  baseUrl: string,
  method: 'GET' | 'POST',
  pathWithQuery: string,
  options: { body?: Record<string, unknown>; requestTimeoutMs?: number } = {},
): Promise<{ status: number; data: T }> {
  const safeBaseUrl = validateLoopbackDailyBaseUrl(baseUrl);
  const safePath = assertAllowedDailyEndpoint(method, pathWithQuery);
  const fullUrl = `${safeBaseUrl}${safePath}`;
  const requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const headers: Record<string, string> = {};
  let encodedBody: string | undefined;

  if (method === 'POST') {
    headers['X-Workbench'] = 'local';
    headers['Content-Type'] = 'application/json';
    encodedBody = JSON.stringify(options.body ?? {});
  }

  let response: Response;
  try {
    response = await fetch(fullUrl, {
      method,
      headers,
      body: encodedBody,
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch (err) {
    if (isConnectionFailure(err)) {
      throw new DailyApiClientError(
        0,
        'SERVER_UNAVAILABLE',
        `로컬 백엔드(${safeBaseUrl})에 연결할 수 없습니다.`,
        true,
      );
    }
    throw new DailyApiClientError(
      0,
      'REQUEST_FAILED',
      err instanceof Error ? err.message : '로컬 백엔드 요청 실행 중 오류가 발생했습니다.',
      false,
    );
  }

  const rawContentType = response.headers.get('content-type') ?? '';
  const isJsonContentType = isJsonMimeContentType(rawContentType);

  let rawBodyText: string;
  try {
    rawBodyText = await response.text();
  } catch (err) {
    if (isConnectionFailure(err) || err instanceof TypeError) {
      throw new DailyApiClientError(
        0,
        'SERVER_UNAVAILABLE',
        `로컬 백엔드(${safeBaseUrl}) 응답 본문 수신 중 연결이 단절되었습니다.`,
        true,
      );
    }
    throw new DailyApiClientError(
      0,
      'BODY_READ_FAILED',
      err instanceof Error ? err.message : '로컬 백엔드 응답 본문을 읽지 못했습니다.',
      true,
    );
  }

  let parsedRaw: unknown = null;
  let jsonParseOk = false;
  if (isJsonContentType) {
    try {
      parsedRaw = JSON.parse(rawBodyText);
      jsonParseOk = true;
    } catch {
      parsedRaw = null;
      jsonParseOk = false;
    }
  }

  const parsedObject =
    jsonParseOk && parsedRaw !== null && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)
      ? (parsedRaw as Record<string, unknown>)
      : null;

  if (!response.ok) {
    const code =
      parsedObject && typeof parsedObject.reasonCode === 'string'
        ? parsedObject.reasonCode
        : parsedObject && typeof parsedObject.code === 'string'
          ? parsedObject.code
          : `HTTP_${response.status}`;
    const message =
      parsedObject && typeof parsedObject.error === 'string'
        ? parsedObject.error
        : `로컬 API 오류 (HTTP ${response.status})`;
    throw new DailyApiClientError(response.status, code, message, false);
  }

  if (!isJsonContentType) {
    throw new DailyApiClientError(
      response.status,
      'INVALID_CONTENT_TYPE',
      `로컬 API가 JSON이 아닌 응답을 반환했습니다(content-type: ${rawContentType || '없음'}).`,
      false,
    );
  }

  if (!parsedObject) {
    throw new DailyApiClientError(
      response.status,
      'INVALID_JSON_RESPONSE',
      '로컬 API가 유효한 JSON 객체를 반환하지 않았습니다.',
      false,
    );
  }

  return { status: response.status, data: parsedObject as T };
}

export function isSyncConflictApiError(err: unknown): err is DailyApiClientError {
  if (!(err instanceof DailyApiClientError)) return false;
  if (err.status !== 409) return false;
  return err.code === 'COLLECTION_ACTIVE' || /장후\s*시세|동기화/.test(err.message);
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface SyncInventoryResponse {
  running?: boolean;
  active?: Record<string, unknown> | null;
}

export interface DatasetsResponse {
  datasets?: ObservedDatasetSnapshot[];
}

interface DailyRunResponse {
  run: DailyRun;
}

interface DailyDetailResponse {
  run: DailyRun;
  bars: DailyPrice[];
}

/**
 * `GET /api/research/datasets` 응답 스키마를 엄격 검증하고 `observed-daily-local` 항목을 추출한다.
 * - `datasets` 배열 부재(예: `{}`) 또는 배열 항목의 `id` 문자열 누락 시 즉시 `INVALID_DATASETS_SCHEMA` 오류를 발생시킨다.
 * - `promotable` 및 `available`은 반드시 엄격 불리언(`=== true`)으로만 판정한다(`"false"` 문자열 진리값 오판 차단).
 */
export function parseAndExtractObservedDataset(payload: unknown): ObservedDatasetSnapshot | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new DailyApiClientError(
      200,
      'INVALID_DATASETS_SCHEMA',
      'GET /api/research/datasets 응답이 유효한 JSON 객체가 아닙니다.',
      false,
    );
  }
  const datasets = (payload as { datasets?: unknown }).datasets;
  if (!Array.isArray(datasets)) {
    throw new DailyApiClientError(
      200,
      'INVALID_DATASETS_SCHEMA',
      'GET /api/research/datasets 응답에 datasets 배열이 누락되었습니다.',
      false,
    );
  }
  for (const item of datasets) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      typeof (item as { id?: unknown }).id !== 'string' ||
      (item as { id: string }).id.trim().length === 0
    ) {
      throw new DailyApiClientError(
        200,
        'INVALID_DATASETS_SCHEMA',
        'GET /api/research/datasets 배열 항목에 유효한 문자열 id가 누락되었습니다.',
        false,
      );
    }
  }
  const found = (datasets as Array<Record<string, unknown>>).find(
    (d) => d.id === 'observed-daily-local',
  );
  if (!found) return null;
  const tradingDays =
    typeof found.tradingDays === 'number' && Number.isFinite(found.tradingDays)
      ? found.tradingDays
      : 0;
  const assetCount =
    typeof found.assetCount === 'number' && Number.isFinite(found.assetCount)
      ? found.assetCount
      : 0;
  return {
    id: String(found.id),
    datasetKind: typeof found.datasetKind === 'string' ? found.datasetKind : '',
    available: found.available === true,
    promotable: found.promotable === true,
    tradingDays,
    assetCount,
    datasetSha: typeof found.datasetSha === 'string' ? found.datasetSha : null,
    sufficiencyStatus: typeof found.sufficiencyStatus === 'string' ? found.sufficiencyStatus : '',
  };
}

export function isSyncInventoryRunning(syncData: SyncInventoryResponse | null | undefined): boolean {
  if (!syncData || typeof syncData !== 'object') return false;
  if (syncData.running === true) return true;
  if (syncData.active !== null && syncData.active !== undefined) return true;
  return false;
}

export interface CollectSingleSymbolOutcome {
  run: DailyRun | null;
  bars: DailyPrice[];
  error: string | null;
  pages: number;
}

function validateRunAdjustmentOutcome(
  candidateRun: DailyRun | null | undefined,
  expectedAdjustment: SingleDailyAdjustment,
  stepCount: number,
  stageLabel: 'start' | 'step' | 'detail',
): CollectSingleSymbolOutcome | null {
  if (!candidateRun || typeof candidateRun !== 'object' || Array.isArray(candidateRun)) {
    return {
      run: null,
      bars: [],
      pages: stepCount,
      error: `서버 응답에 수집 상태 객체(run)가 누락되었습니다(요청: ${expectedAdjustment}, 단계: ${stageLabel}).`,
    };
  }
  const returnedAdjustment = candidateRun.adjustment;
  if (returnedAdjustment !== expectedAdjustment) {
    return {
      run: candidateRun,
      bars: [],
      pages: candidateRun.status?.pages ?? stepCount,
      error:
        returnedAdjustment === undefined
          ? `서버 응답에 조정구분(run.adjustment)이 누락되었습니다(요청: ${expectedAdjustment}, 단계: ${stageLabel}).`
          : `서버 응답 조정구분(${String(returnedAdjustment)})이 요청(${expectedAdjustment})과 일치하지 않습니다(단계: ${stageLabel}).`,
    };
  }
  return null;
}

export async function collectSingleSymbol(
  callApi: <T>(
    method: 'GET' | 'POST',
    apiPath: string,
    body?: Record<string, unknown>,
  ) => Promise<{ status: number; data: T }>,
  params: {
    code: string;
    adjustment: SingleDailyAdjustment;
    runId: string;
    from: string;
    to: string;
    expectedDates: string[];
    stepDelayMs: number;
    maxStepsPerSymbol: number;
    nowFn: () => Date;
    runCaptureDate: string;
  },
): Promise<CollectSingleSymbolOutcome> {
  const assertMidnightSafe = () => {
    const check = checkMidnightSafety(params.nowFn, params.runCaptureDate);
    if (!check.ok) {
      throw new AbortSyncLoopError(check.status, check.reason, check.exitCode);
    }
  };

  assertMidnightSafe();
  const startRes = await callApi<DailyRunResponse>('POST', '/api/data/daily', {
    id: params.runId,
    code: params.code,
    from: params.from,
    to: params.to,
    adjustment: params.adjustment,
    calendar: {
      source: calendarSource,
      dates: params.expectedDates,
    },
  });

  const startInvalid = validateRunAdjustmentOutcome(startRes.data?.run, params.adjustment, 0, 'start');
  if (startInvalid) {
    return startInvalid;
  }

  let run = startRes.data.run;
  let stepCount = 0;

  while (!run.coverageComplete && run.nextDate !== null) {
    if (stepCount >= params.maxStepsPerSymbol) {
      return {
        run,
        bars: [],
        pages: run.status?.pages ?? stepCount,
        error: `최대 스텝 상한(${params.maxStepsPerSymbol})을 초과했습니다.`,
      };
    }
    if (stepCount > 0 && params.stepDelayMs > 0) {
      await sleepMs(params.stepDelayMs);
    }
    assertMidnightSafe();
    stepCount += 1;
    const stepRes = await callApi<DailyRunResponse>('POST', '/api/data/daily/step', {
      id: params.runId,
    });
    const stepInvalid = validateRunAdjustmentOutcome(stepRes.data?.run, params.adjustment, stepCount, 'step');
    if (stepInvalid) {
      return stepInvalid;
    }
    run = stepRes.data.run;
    if (typeof run.status?.error === 'string' && run.status.error.trim().length > 0) {
      return {
        run,
        bars: [],
        pages: run.status?.pages ?? stepCount,
        error: run.status.error,
      };
    }
  }

  if (!UUID_RE.test(params.runId)) {
    throw new SyncDailyCliError('INVALID_RUN_ID', `유효하지 않은 수집 ID입니다: ${params.runId}`);
  }
  const detailRes = await callApi<DailyDetailResponse>('GET', `/api/data/daily/${params.runId}`);
  const finalRun = detailRes.data?.run;
  const detailInvalid = validateRunAdjustmentOutcome(finalRun, params.adjustment, stepCount, 'detail');
  if (detailInvalid) {
    return detailInvalid;
  }
  const bars = Array.isArray(detailRes.data.bars) ? detailRes.data.bars : [];
  return {
    run: finalRun,
    bars,
    pages: finalRun.status?.pages ?? stepCount,
    error:
      typeof finalRun.status?.error === 'string' && finalRun.status.error.trim().length > 0
        ? finalRun.status.error
        : null,
  };
}
