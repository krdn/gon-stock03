/**
 * 전략 연구 백엔드 HTTP 라우터 및 서비스 마운트(`server/research/routes.ts`).
 * - `/api/research/*` 전 엔드포인트의 query, path parameter, JSON body를 엄격 검증한다.
 * - 경로 순회(`../`), 파일시스템 경로, URL 스킴, 쉘 메타문자, 비허용 enum/범위 외 수치를 즉시 `400 Bad Request`로 거절한다.
 * - 운영 모듈(`server/kis`, `server/paper`, `server/realtime`, `server/store`, `server/engine`, `server/http`)을
 *   일절 import하지 않고 오직 읽기 전용 콜백(`getRiskHalted`, `getWorkspaceDbPath`)만 주입받는다.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { WorkerOptions } from 'node:worker_threads';
import {
  CORPORATE_ACTION_RULE_VERSION,
  assertCorporateActionSymbolCode,
  normalizeToIsoDate,
  resolveActiveCorporateActionEvents,
  type CorporateActionEventRecord,
} from '../../shared/quant/corporate-actions.ts';
import { DEFAULT_MANUAL_PRESET_RISK } from '../../shared/quant/guardrail-induction.ts';
import { genomeWarmup, isPortfolioSignal } from '../../shared/quant/signals.ts';
import { sliceUniverseByIndex } from '../../shared/quant/splits.ts';
import type {
  PromotionStage,
  StrategyFamily,
  StrategyGenomeV1,
} from '../../shared/quant/types.ts';
import { lookupGenomeAblationColdReadOnly } from './ablation-db.ts';
import { ArenaEngine } from './arena-engine.ts';
import { readAutopilotStatus } from './autopilot-status-reader.ts';
import {
  ComputePoolOverloadedError,
  DEFAULT_COMPUTE_RETRY_AFTER_SEC,
  ResearchComputePool,
} from './compute-pool.ts';
import type { ComputeTaskKind } from './compute-worker.ts';
import { resolveAdjacentResearchDbPath } from './db-paths.ts';
import {
  listResearchDatasetSummaries,
  loadSyntheticBenchmarkDataset,
} from './datasets.ts';
import { readPaperFeedback } from './paper-feedback-reader.ts';
import { evaluateAndCreateCandidate } from './promotion.ts';
import { ResearchRunner } from './research-runner.ts';
import {
  ABLATION_STORED_CORRUPT_ERROR_CODE,
  ResearchStore,
  assertIsolatedResearchDbPath,
  type AsyncDbWriteRetryOptions,
  type AtomicAblationCasResult,
} from './research-store.ts';
import { readLocalRsiRuns } from './rsi-runs-reader.ts';
import { ForwardPaperError } from '../../shared/research/alpha-forward-paper-types.ts';
import { readAlphaForwardPaperDashboardView } from '../../shared/research/alpha-forward-paper-view.ts';
import {
  AiAlphaStorePathError,
  readAiAlphaArtifactsView,
  readAiAlphaHeadToHeadView,
  readAiAlphaLatestScoresView,
  type AiAlphaSymbolNameResolver,
} from './ai-alpha-store.ts';
import {
  ALLOWED_PROMOTION_STAGES,
  ARENA_SESSION_STATES,
  RESEARCH_RUN_STATES,
  ResearchHttpError,
  assertAllowedObjectKeys,
  assertSafeIdentifier,
  isPlainObject,
  isResearchSecurityError,
  isRiskHaltedFailClosed,
  type ArenaSessionState,
  type ResearchRunState,
} from './types.ts';

export { isResearchSecurityError };

const MAX_JSON_BODY_BYTES = 65_536;
const MAX_ABLATION_JOB_ENTRIES = 256;
const ABLATION_INITIAL_CAPITAL = 100_000_000;
const ALLOWED_FAMILIES: ReadonlySet<string> = new Set([
  'single_rule',
  'portfolio_allocation',
  'p1_alpha',
  'ensemble',
]);

const RAW_URI_FORBIDDEN_RE = /(\.\.|\\|%2e%2e|%2f|%5c|%00|[\0\r\n;$`|<>\s])/i;

/**
 * 인메모리 Ablation 백그라운드 작업 레지스트리 항목.
 * - 서버 재시작 시 인메모리 상태가 소실되더라도 `GET /api/research/ablation/:genomeId`는
 *   DB 미산출 시 `404 { error: 'ABLATION_NOT_COMPUTED', status: 'idle' }`로 안전 수렴한다.
 */
export interface AblationJobEntry {
  jobId: string;
  genomeId: string;
  status: 'running' | 'failed';
  errorCode?: string;
  message?: string;
  updatedAt: number;
}

function countRunningAblationJobs(registry: Map<string, AblationJobEntry>): number {
  let count = 0;
  for (const entry of registry.values()) {
    if (entry.status === 'running') count += 1;
  }
  return count;
}

function pruneFailedAblationJobs(registry: Map<string, AblationJobEntry>): void {
  if (registry.size <= MAX_ABLATION_JOB_ENTRIES) return;
  for (const [key, entry] of registry.entries()) {
    if (registry.size <= MAX_ABLATION_JOB_ENTRIES) break;
    if (entry.status === 'failed') {
      registry.delete(key);
    }
  }
}

function isAllowedLocalOriginHeader(originHeader: string | string[] | undefined): boolean {
  if (originHeader === undefined) return true;
  const raw = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (typeof raw !== 'string' || raw.trim().length === 0) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

export interface ResearchMountOptions {
  researchDbPath?: string;
  workspaceDbPath?: string;
  getWorkspaceDbPath?: () => string;
  getRiskHalted?: (barIndex?: number) => unknown;
  maxConcurrentRuns?: number;
  maxConcurrentComputeWorkers?: number;
  maxComputeQueueSize?: number;
  runTimeoutMs?: number;
  computeTimeoutMs?: number;
  computeQueueTimeoutMs?: number;
  leaseMs?: number;
  sweepIntervalMs?: number;
  queuedOrphanGraceMs?: number;
  now?: () => number;
  iterationDelayMs?: number;
  rsiDir?: string;
  forwardPaperDir?: string;
  aiAlphaDir?: string;
  /** `GET /api/research/ai-alpha/latest-scores` 표시 보강용 읽기 전용 종목명 리졸버(미지정 시 정적 폴백만 사용). */
  resolveSymbolNames?: AiAlphaSymbolNameResolver;
  seedsDir?: string;
  nodeEnv?: string;
  projectRoot?: string;
  leaseOwner?: string;
  resolveWorkerUrl?: () => URL;
  resolveComputeWorkerUrl?: () => URL;
  onWorkerSpawned?: (info: { runId: string; options: WorkerOptions }) => void;
  onComputeWorkerSpawned?: (info: {
    taskId: string;
    kind: ComputeTaskKind;
    options: WorkerOptions;
  }) => void;
  beforeAblationCasCommit?: (genomeId: string) => void | Promise<void>;
  onAblationCasResult?: (info: { genomeId: string } & AtomicAblationCasResult) => void;
  /** 테스트·튜닝용 비차단 SQLite 쓰기 잠금 재시도 옵션(기본 1500ms). */
  dbWriteRetry?: AsyncDbWriteRetryOptions;
  /** 테스트·관측용: Ablation 슬라이스 준비 직전 콜백(admission 전 미호출 검증용). */
  onAblationPrepareSlice?: (genomeId: string) => void;
  /** 테스트·관측용: 콜드 `GET /api/research/ablation/:genomeId` immutable 읽기 직후 훅. */
  afterColdAblationImmutableRead?: (attempt: number) => void;
  /** 구조화된 연구 경고 로그 싱크(미지정 시 `console.warn` JSON 출력, 원시 DB 페이로드 비노출). */
  onWarnLog?: (entry: ResearchAblationWarnLogEntry) => void;
  eagerInit?: boolean;
}

export interface ResearchAblationWarnLogEntry {
  readonly event:
    | 'ablation_stored_corrupt_rejected'
    | 'ablation_stored_corrupt_cas_conflict'
    | 'genome_stored_corrupt_rejected';
  readonly phase: 'precheck' | 'cas_commit';
  readonly genomeId: string;
  readonly jobId: string;
  readonly errorCode: string;
  readonly message: string;
}

export interface ResearchServiceInstance {
  readonly store: ResearchStore;
  readonly runner: ResearchRunner;
  readonly arena: ArenaEngine;
  readonly computePool: ResearchComputePool;
  readonly ablationJobs: Map<string, AblationJobEntry>;
  readonly shutdownSignal: AbortSignal;
  isClosed(): boolean;
  trackPendingSave<T>(promise: Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface ResearchMountHandle {
  handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void>;
  hasActiveService(): boolean;
  close(): Promise<void>;
  getService(): ResearchServiceInstance;
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(payload));
}

async function readStrictJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new ResearchHttpError(
        400,
        'PAYLOAD_TOO_LARGE',
        `요청 본문 크기 상한(${maxBytes} bytes)을 초과했습니다.`,
      );
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (rawText.length === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ResearchHttpError(400, 'INVALID_JSON', '올바른 JSON 형식의 본문이 필요합니다.');
  }

  if (!isPlainObject(parsed)) {
    throw new ResearchHttpError(
      400,
      'INVALID_JSON_OBJECT',
      '요청 본문은 JSON 객체여야 합니다.',
    );
  }
  return parsed;
}

function parseStrictQuery(
  rawUrl: string,
  allowedKeys: ReadonlySet<string>,
): URLSearchParams {
  const parsed = new URL(rawUrl, 'http://127.0.0.1');
  const rawSearch = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
  if (rawSearch.length === 0) {
    return parsed.searchParams;
  }

  const segments = rawSearch.split('&');
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new ResearchHttpError(400, 'INVALID_QUERY', '빈 쿼리 세그먼트는 허용되지 않습니다.');
    }
  }

  const seenKeys = new Set<string>();
  for (const key of parsed.searchParams.keys()) {
    if (!allowedKeys.has(key)) {
      throw new ResearchHttpError(
        400,
        'UNKNOWN_QUERY_PARAM',
        '허용되지 않은 쿼리 파라미터가 포함되어 있습니다.',
      );
    }
    if (seenKeys.has(key) || parsed.searchParams.getAll(key).length > 1) {
      throw new ResearchHttpError(
        400,
        'DUPLICATE_QUERY_PARAM',
        '중복된 쿼리 파라미터가 포함되어 있습니다.',
      );
    }
    seenKeys.add(key);
  }
  return parsed.searchParams;
}

function parseOptionalIntParam(
  raw: string | null,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new ResearchHttpError(
      400,
      'INVALID_QUERY_NUMBER',
      `${name} 파라미터는 ${min}~${max} 범위의 정수여야 합니다.`,
    );
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new ResearchHttpError(
      400,
      'INVALID_QUERY_NUMBER',
      `${name} 파라미터 범위를 벗어났습니다(${min}~${max}).`,
    );
  }
  return num;
}

function parseOptionalExpectedRevision(body: Record<string, unknown>): number | undefined {
  if (body.expectedRevision === undefined) return undefined;
  if (
    typeof body.expectedRevision !== 'number' ||
    !Number.isSafeInteger(body.expectedRevision) ||
    body.expectedRevision < 1
  ) {
    throw new ResearchHttpError(
      400,
      'INVALID_EXPECTED_REVISION',
      'expectedRevision은 1 이상의 정수여야 합니다.',
    );
  }
  return body.expectedRevision;
}

function collectRequiredGenomeCodes(genome: StrategyGenomeV1): string[] {
  const codes = new Set<string>();
  for (const c of genome.universe.codes) {
    codes.add(c);
  }
  if (typeof genome.universe.safeAsset === 'string' && genome.universe.safeAsset.length > 0) {
    codes.add(genome.universe.safeAsset);
  }
  if (isPortfolioSignal(genome.signal)) {
    for (const c of genome.signal.assets) {
      codes.add(c);
    }
    if (typeof genome.signal.safeAsset === 'string' && genome.signal.safeAsset.length > 0) {
      codes.add(genome.signal.safeAsset);
    }
  }
  return [...codes];
}

/**
 * 독립 실행 및 테스트 주입이 가능한 연구 서비스 인스턴스를 생성한다.
 */
export function createResearchService(options: ResearchMountOptions): ResearchServiceInstance {
  const defaultWsFallback = options.projectRoot
    ? path.resolve(options.projectRoot, '.local/workspace.sqlite')
    : path.resolve('.local/workspace.sqlite');
  const getWorkspaceDbPath =
    options.getWorkspaceDbPath ??
    (() => options.workspaceDbPath ?? defaultWsFallback);
  const getRiskHalted = options.getRiskHalted ?? (() => true);

  const workspaceDbPath = getWorkspaceDbPath();
  const { researchDbPath: resolvedResearchDbPath, usingDefaultInMemory } =
    resolveAdjacentResearchDbPath(workspaceDbPath, options.researchDbPath);

  const store = new ResearchStore({
    researchDbPath: resolvedResearchDbPath,
    workspaceDbPath,
    seedsDir: options.seedsDir,
    maxConcurrentRuns: options.maxConcurrentRuns,
    allowDistinctInMemory: usingDefaultInMemory,
    leaseOwner: options.leaseOwner,
    queuedOrphanGraceMs: options.queuedOrphanGraceMs,
    now: options.now,
  });

  const runner = new ResearchRunner({
    store,
    getWorkspaceDbPath,
    nodeEnv: options.nodeEnv,
    runTimeoutMs: options.runTimeoutMs,
    leaseMs: options.leaseMs,
    sweepIntervalMs: options.sweepIntervalMs,
    iterationDelayMs: options.iterationDelayMs,
    resolveWorkerUrl: options.resolveWorkerUrl,
    onWorkerSpawned: options.onWorkerSpawned,
  });

  const computePool = new ResearchComputePool({
    nodeEnv: options.nodeEnv,
    maxConcurrentWorkers: options.maxConcurrentComputeWorkers,
    maxQueueSize: options.maxComputeQueueSize,
    computeTimeoutMs: options.computeTimeoutMs,
    queueTimeoutMs: options.computeQueueTimeoutMs,
    resolveComputeWorkerUrl: options.resolveComputeWorkerUrl,
    onWorkerSpawned: options.onComputeWorkerSpawned,
  });

  const arena = new ArenaEngine({
    store,
    getRiskHalted,
    getWorkspaceDbPath,
    computePool,
  });

  const ablationJobs = new Map<string, AblationJobEntry>();
  const shutdownController = new AbortController();
  const pendingSaves = new Set<Promise<unknown>>();
  let closed = false;

  const trackPendingSave = <T>(promise: Promise<T>): Promise<T> => {
    const tracked = promise.then(
      () => undefined,
      () => undefined,
    );
    pendingSaves.add(tracked);
    void tracked.finally(() => {
      pendingSaves.delete(tracked);
    });
    return promise;
  };

  let closePromise: Promise<void> | null = null;

  return {
    store,
    runner,
    arena,
    computePool,
    ablationJobs,
    shutdownSignal: shutdownController.signal,
    isClosed(): boolean {
      return closed || shutdownController.signal.aborted;
    },
    trackPendingSave,
    close(): Promise<void> {
      if (!closePromise) {
        closePromise = (async () => {
          closed = true;
          shutdownController.abort();
          ablationJobs.clear();
          await runner.dispose();
          await arena.dispose();
          await computePool.dispose();
          while (pendingSaves.size > 0) {
            await Promise.allSettled(Array.from(pendingSaves));
          }
          store.close();
        })();
      }
      return closePromise;
    },
  };
}

/**
 * 비보안 연구 초기화 오류가 발생했을 때 운영 서버 부팅을 막지 않고
 * `/api/research/*` 요청에만 `503 RESEARCH_SERVICE_UNAVAILABLE`을 응답하는 격하 핸들러를 생성한다.
 */
export function createDegradedResearchMount(cause: unknown): ResearchMountHandle {
  const detailMsg =
    cause instanceof Error && cause.message.length > 0
      ? cause.message
      : '연구 서브시스템을 초기화하지 못했습니다.';

  const unavailableError = () =>
    new ResearchHttpError(
      503,
      'RESEARCH_SERVICE_UNAVAILABLE',
      `연구 서비스가 일시적으로 비활성화되었습니다: ${detailMsg}`,
    );

  return {
    hasActiveService(): boolean {
      return false;
    },
    getService(): ResearchServiceInstance {
      throw unavailableError();
    },
    async close(): Promise<void> {
      // 비활성 상태 종료 무동작
    },
    async handle(_req: IncomingMessage, res: ServerResponse, _pathname: string): Promise<void> {
      const err = unavailableError();
      sendJson(res, err.status, {
        code: err.code,
        error: err.message,
      });
    },
  };
}

/**
 * `server/http.ts`에 최소 접촉으로 장착되는 `/api/research/*` 라우트 핸들러를 생성한다.
 * - `FORBIDDEN_SHARED_WORKSPACE_DB` 등 보안 격리 위반은 부팅 즉시 예외를 throw해 서버 기동을 차단한다.
 * - 시드 손상 등 비보안 초기화 오류는 운영 서버 부팅을 막지 않고 `/api/research/*`만 503으로 격하한다.
 */
export function createResearchMount(
  baseCallbacks: {
    getRiskHalted: (barIndex?: number) => unknown;
    getWorkspaceDbPath: () => string;
  },
  customOptions?: ResearchMountOptions,
): ResearchMountHandle {
  const mergedOptions: ResearchMountOptions = {
    getRiskHalted: baseCallbacks.getRiskHalted,
    getWorkspaceDbPath: baseCallbacks.getWorkspaceDbPath,
    ...customOptions,
  };

  const getWorkspaceDbPath = mergedOptions.getWorkspaceDbPath!;
  const getRiskHalted = mergedOptions.getRiskHalted!;

  // 부팅 시점 물리 DB 격리 보안 가드 선실행 (위반 시 무조건 부팅 차단)
  const wsPath = getWorkspaceDbPath();
  const { researchDbPath: resolvedResearchDbPath, usingDefaultInMemory } =
    resolveAdjacentResearchDbPath(wsPath, mergedOptions.researchDbPath);

  assertIsolatedResearchDbPath(resolvedResearchDbPath, wsPath, {
    allowDistinctInMemory: usingDefaultInMemory,
  });

  let service: ResearchServiceInstance | null = null;
  let initFailure: unknown = null;
  let closing = false;

  const ensureService = (): ResearchServiceInstance => {
    if (closing) {
      throw new ResearchHttpError(503, 'SERVICE_CLOSING', '서버가 종료 중입니다.');
    }
    if (service) {
      return service;
    }
    if (initFailure !== null) {
      const msg =
        initFailure instanceof Error
          ? initFailure.message
          : '연구 서비스 초기화에 실패했습니다.';
      throw new ResearchHttpError(
        503,
        'RESEARCH_SERVICE_UNAVAILABLE',
        `연구 서비스가 비활성화 상태입니다: ${msg}`,
      );
    }
    try {
      service = createResearchService(mergedOptions);
      return service;
    } catch (err) {
      if (isResearchSecurityError(err)) {
        throw err;
      }
      initFailure = err;
      const msg = err instanceof Error ? err.message : '연구 서비스 초기화에 실패했습니다.';
      throw new ResearchHttpError(
        503,
        'RESEARCH_SERVICE_UNAVAILABLE',
        `연구 서비스가 비활성화 상태입니다: ${msg}`,
      );
    }
  };

  // eagerInit === true가 명시된 경우에만 부팅 즉시 오픈하고, 기본 경로에서는 첫 /api/research/* 요청까지 DB 생성을 지연한다.
  if (mergedOptions.eagerInit === true) {
    try {
      service = createResearchService(mergedOptions);
    } catch (err) {
      if (isResearchSecurityError(err)) {
        throw err;
      }
      initFailure = err;
      service = null;
    }
  }

  return {
    hasActiveService(): boolean {
      return service !== null;
    },

    getService(): ResearchServiceInstance {
      return ensureService();
    },

    async close(): Promise<void> {
      closing = true;
      if (service) {
        const active = service;
        service = null;
        await active.close();
      }
    },

    async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
      try {
        const rawUrl = req.url ?? pathname;
        if (RAW_URI_FORBIDDEN_RE.test(rawUrl) || pathname.includes('&')) {
          throw new ResearchHttpError(
            400,
            'INVALID_REQUEST_URI',
            '요청 경로 또는 쿼리에 금지된 문자가 포함되어 있습니다.',
          );
        }

        let decodedUrl: string;
        try {
          decodedUrl = decodeURIComponent(rawUrl);
        } catch {
          throw new ResearchHttpError(400, 'INVALID_URI_ENCODING', '잘못된 URL 인코딩입니다.');
        }
        if (decodedUrl.includes('..') || decodedUrl.includes('\\') || decodedUrl.includes('\0')) {
          throw new ResearchHttpError(
            400,
            'INVALID_REQUEST_URI',
            '경로 순회 패턴이 감지되었습니다.',
          );
        }

        const method = req.method ?? 'GET';
        if (method !== 'GET' && method !== 'POST') {
          sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: '허용하지 않는 HTTP 메서드입니다.' });
          return;
        }

        const prefix = '/api/research';
        const subPath = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : pathname;
        const segments = subPath.split('/').filter((s) => s.length > 0);

        // 0-a. GET /api/research/autopilot-status (ensureService 이전 처리 — research.sqlite 미생성 보장)
        if (segments.length === 1 && segments[0] === 'autopilot-status') {
          if (closing) {
            throw new ResearchHttpError(503, 'SERVICE_CLOSING', '서버가 종료 중입니다.');
          }
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          const status = readAutopilotStatus({
            workspaceDbPath: getWorkspaceDbPath(),
            nowMs: mergedOptions.now?.(),
          });
          sendJson(res, 200, status);
          return;
        }

        // 0-b. GET /api/research/paper-feedback (ensureService 이전 처리 — research.sqlite 미생성 보장)
        if (segments.length === 1 && segments[0] === 'paper-feedback') {
          if (closing) {
            throw new ResearchHttpError(503, 'SERVICE_CLOSING', '서버가 종료 중입니다.');
          }
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          const feedback = readPaperFeedback({
            workspaceDbPath: getWorkspaceDbPath(),
          });
          sendJson(res, 200, feedback);
          return;
        }

        // 0-c. GET /api/research/ablation/:genomeId (콜드 스타트 순수 읽기 전용 — ensureService 이전 처리)
        // 미초기화 lazy mount에서 DB 파일 미생성·시드 미INSERT·중단 run 미복구(쓰기 0건)를 보장한다.
        if (segments.length === 2 && segments[0] === 'ablation' && method === 'GET') {
          if (closing) {
            throw new ResearchHttpError(503, 'SERVICE_CLOSING', '서버가 종료 중입니다.');
          }
          parseStrictQuery(rawUrl, new Set());
          const genomeId = assertSafeIdentifier(segments[1], 'genomeId', 80);

          if (service !== null) {
            const rec = service.store.getGenomeOrThrow(genomeId);
            if (rec.ablation !== null) {
              sendJson(res, 200, {
                genomeId: rec.genomeId,
                ablation: rec.ablation,
                guardrailEvidence: rec.guardrailEvidence ?? [],
              });
              return;
            }

            const job = service.ablationJobs.get(rec.genomeId);
            if (job?.status === 'running') {
              sendJson(res, 404, {
                code: 'ABLATION_NOT_COMPUTED',
                error: 'ABLATION_NOT_COMPUTED',
                status: 'running',
                jobId: job.jobId,
                genomeId: rec.genomeId,
                message: '해당 게놈의 Ablation 계산이 백그라운드 워커에서 진행 중입니다.',
              });
              return;
            }
            if (job?.status === 'failed') {
              sendJson(res, 404, {
                code: 'ABLATION_NOT_COMPUTED',
                error: 'ABLATION_NOT_COMPUTED',
                status: 'failed',
                jobId: job.jobId,
                genomeId: rec.genomeId,
                ...(job.errorCode ? { errorCode: job.errorCode } : {}),
                message: job.message ?? 'Ablation 계산 중 오류가 발생했습니다.',
              });
              return;
            }

            sendJson(res, 404, {
              code: 'ABLATION_NOT_COMPUTED',
              error: 'ABLATION_NOT_COMPUTED',
              status: 'idle',
              genomeId: rec.genomeId,
              message:
                '해당 게놈의 Ablation 결과가 아직 산출되지 않았습니다. POST /api/research/ablation/:genomeId로 계산을 시작하세요.',
            });
            return;
          }

          if (initFailure !== null) {
            const msg =
              initFailure instanceof Error
                ? initFailure.message
                : '연구 서비스 초기화에 실패했습니다.';
            throw new ResearchHttpError(
              503,
              'RESEARCH_SERVICE_UNAVAILABLE',
              `연구 서비스가 비활성화 상태입니다: ${msg}`,
            );
          }

          const coldLookup = lookupGenomeAblationColdReadOnly({
            researchDbPath: resolvedResearchDbPath,
            workspaceDbPath: wsPath,
            genomeId,
            seedsDir: mergedOptions.seedsDir,
            afterImmutableReadHook: mergedOptions.afterColdAblationImmutableRead,
          });
          if (!coldLookup.found) {
            throw new ResearchHttpError(
              404,
              'GENOME_NOT_FOUND',
              `전략 게놈을 찾을 수 없습니다(${genomeId}).`,
            );
          }
          if (coldLookup.ablation !== null) {
            sendJson(res, 200, {
              genomeId: coldLookup.genomeId,
              ablation: coldLookup.ablation,
              guardrailEvidence: coldLookup.guardrailEvidence,
            });
            return;
          }
          sendJson(res, 404, {
            code: 'ABLATION_NOT_COMPUTED',
            error: 'ABLATION_NOT_COMPUTED',
            status: 'idle',
            genomeId: coldLookup.genomeId,
            message:
              '해당 게놈의 Ablation 결과가 아직 산출되지 않았습니다. POST /api/research/ablation/:genomeId로 계산을 시작하세요.',
          });
          return;
        }

        // 0-d. GET /api/research/alpha-forward-paper (콜드 스타트 순수 읽기 전용 — ensureService 이전 처리)
        // research.sqlite 미생성, KIS·WebSocket 무접촉, 미초기화 폴더 디스크 쓰기 0건을 보장하며 비-GET 쓰기 메서드를 405로 차단한다.
        if (
          (segments.length === 1 && segments[0] === 'alpha-forward-paper') ||
          (segments.length === 2 &&
            segments[0] === 'forward-paper' &&
            segments[1] === 'alpha-ab-v1')
        ) {
          if (closing) {
            throw new ResearchHttpError(503, 'SERVICE_CLOSING', '서버가 종료 중입니다.');
          }
          if (method !== 'GET') {
            sendJson(res, 405, {
              code: 'METHOD_NOT_ALLOWED',
              error: '모의 전진 검증 조회 API는 읽기 전용(GET)만 허용합니다.',
            });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          try {
            // 대시보드 조회 API는 forwardPaperDir 미지정 시 기본 원장 경로를 읽기 전용으로 확인한다.
            // 반면 POST /runs/:id/candidates의 Stage 2 검증은 격리 테스트 오염 방지를 위해
            // mergedOptions.forwardPaperDir(예: GON_ALPHA_FORWARD_PAPER_DIR 주입)이 명시된 경우에만 활성화된다.
            const view = readAlphaForwardPaperDashboardView(mergedOptions.forwardPaperDir);
            sendJson(res, 200, view);
            return;
          } catch (fpErr) {
            if (fpErr instanceof ForwardPaperError && fpErr.code === 'UNSAFE_LEDGER_PATH') {
              throw new ResearchHttpError(
                400,
                'UNSAFE_LEDGER_PATH',
                '안전하지 않은 모의 전진 검증 원장 경로가 거부되었습니다.',
              );
            }
            throw fpErr;
          }
        }

        // 0-e. GET /api/research/ai-alpha/{artifacts,head-to-head,latest-scores} (콜드 스타트 순수 읽기 전용 — ensureService 이전 처리)
        // research.sqlite·workspace.sqlite 미접촉, 심볼릭 링크·경로 탐색 거부, 비-GET 메서드 405 차단.
        if (segments.length >= 1 && segments[0] === 'ai-alpha') {
          if (closing) {
            throw new ResearchHttpError(503, 'SERVICE_CLOSING', '서버가 종료 중입니다.');
          }
          if (method !== 'GET') {
            sendJson(res, 405, {
              code: 'METHOD_NOT_ALLOWED',
              error: 'AI Alpha 조회 API는 읽기 전용(GET)만 허용합니다.',
            });
            return;
          }
          if (segments.length !== 2) {
            throw new ResearchHttpError(404, 'NOT_FOUND', '존재하지 않는 AI Alpha 조회 경로입니다.');
          }
          parseStrictQuery(rawUrl, new Set());
          try {
            const sub = segments[1];
            if (sub === 'artifacts') {
              sendJson(res, 200, readAiAlphaArtifactsView(mergedOptions.aiAlphaDir));
              return;
            }
            if (sub === 'head-to-head') {
              sendJson(res, 200, readAiAlphaHeadToHeadView(mergedOptions.aiAlphaDir));
              return;
            }
            if (sub === 'latest-scores') {
              // forwardPaperDir 미지정 시 대시보드 조회(routes.ts:801)와 동일하게 기본 원장 경로로 읽기 전용 교차 검증한다.
              sendJson(
                res,
                200,
                readAiAlphaLatestScoresView(
                  mergedOptions.aiAlphaDir,
                  mergedOptions.forwardPaperDir,
                  mergedOptions.resolveSymbolNames,
                ),
              );
              return;
            }
            throw new ResearchHttpError(404, 'NOT_FOUND', '존재하지 않는 AI Alpha 조회 경로입니다.');
          } catch (aiErr) {
            if (aiErr instanceof AiAlphaStorePathError) {
              throw new ResearchHttpError(
                400,
                'UNSAFE_AI_ALPHA_PATH',
                '안전하지 않은 AI Alpha 경로가 거부되었습니다.',
              );
            }
            if (aiErr instanceof ForwardPaperError && aiErr.code === 'UNSAFE_LEDGER_PATH') {
              throw new ResearchHttpError(
                400,
                'UNSAFE_LEDGER_PATH',
                '안전하지 않은 모의 전진 검증 원장 경로가 거부되었습니다.',
              );
            }
            throw aiErr;
          }
        }

        if (method === 'POST') {
          if (
            req.headers['sec-fetch-site'] === 'cross-site' ||
            !isAllowedLocalOriginHeader(req.headers.origin) ||
            req.headers['x-workbench'] !== 'local'
          ) {
            sendJson(res, 403, { error: '워크스페이스 요청 검증에 실패했습니다.' });
            return;
          }
          const rawCt = Array.isArray(req.headers['content-type'])
            ? req.headers['content-type'].join(',')
            : (req.headers['content-type'] ?? '');
          const mimeEssence = rawCt.split(';', 1)[0]?.trim().toLowerCase() ?? '';
          if (mimeEssence !== 'application/json') {
            throw new ResearchHttpError(
              400,
              'INVALID_CONTENT_TYPE',
              'Content-Type: application/json 헤더가 필요합니다.',
            );
          }
        }

        const svc = ensureService();

        // 1. GET /api/research/overview
        if (segments.length === 1 && segments[0] === 'overview') {
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          const counts = svc.store.getOverviewCounts();
          const datasets = listResearchDatasetSummaries(getWorkspaceDbPath());
          const recentRuns = svc.store.listRuns({ limit: 10 });
          const topGenomes = svc.store.listGenomes({ limit: 10 });
          sendJson(res, 200, {
            counts,
            nCumulative: counts.trialsCumulative,
            nCumulativeByFamily: counts.trialsCumulativeByFamily,
            riskHalted: isRiskHaltedFailClosed(getRiskHalted),
            promotionStageCeiling: 'paper_probation',
            allowedStages: ALLOWED_PROMOTION_STAGES,
            datasets,
            recentRuns,
            topGenomes,
          });
          return;
        }

        // 2. GET /api/research/datasets
        if (segments.length === 1 && segments[0] === 'datasets') {
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          sendJson(res, 200, {
            datasets: listResearchDatasetSummaries(getWorkspaceDbPath()),
          });
          return;
        }

        // 3. GET / POST /api/research/runs
        if (segments.length === 1 && segments[0] === 'runs') {
          if (method === 'GET') {
            const q = parseStrictQuery(rawUrl, new Set(['limit', 'state']));
            const limit = parseOptionalIntParam(q.get('limit'), 'limit', 1, 200);
            const rawState = q.get('state');
            let state: ResearchRunState | undefined;
            if (rawState !== null) {
              if (!(RESEARCH_RUN_STATES as readonly string[]).includes(rawState)) {
                throw new ResearchHttpError(400, 'INVALID_RUN_STATE', '유효하지 않은 state 필터입니다.');
              }
              state = rawState as ResearchRunState;
            }
            sendJson(res, 200, {
              runs: svc.store.listRuns({ limit, state }),
            });
            return;
          }

          parseStrictQuery(rawUrl, new Set());
          const body = await readStrictJsonBody(req);
          assertAllowedObjectKeys(
            body,
            new Set([
              'datasetId',
              'seed',
              'mode',
              'budgetPreset',
              'parentGenomeId',
              'idempotencyKey',
            ]),
            'POST /api/research/runs',
          );
          const result = svc.runner.startRun(body);
          sendJson(res, result.replayed ? 200 : 202, result);
          return;
        }

        // 4. GET /api/research/runs/:id
        if (segments.length === 2 && segments[0] === 'runs') {
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          const runId = assertSafeIdentifier(segments[1], 'runId', 80);
          const run = svc.store.getRunOrThrow(runId);
          const trials = svc.store.listTrialsForRun(runId);
          sendJson(res, 200, { run, trials });
          return;
        }

        // 5. /api/research/runs/:id/<subAction>
        if (segments.length === 3 && segments[0] === 'runs') {
          const runId = assertSafeIdentifier(segments[1], 'runId', 80);
          const sub = segments[2];

          if (sub === 'events') {
            if (method !== 'GET') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
              return;
            }
            const q = parseStrictQuery(rawUrl, new Set(['after']));
            const after = parseOptionalIntParam(q.get('after'), 'after', 0, 1_000_000) ?? 0;
            const resEvents = svc.store.listRunEventsAfter(runId, after);
            sendJson(res, 200, {
              runId: resEvents.run.id,
              state: resEvents.run.state,
              revision: resEvents.run.revision,
              lastSeq: resEvents.lastSeq,
              events: resEvents.events,
            });
            return;
          }

          if (sub === 'pause') {
            if (method !== 'POST') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'POST 요청만 허용됩니다.' });
              return;
            }
            parseStrictQuery(rawUrl, new Set());
            const body = await readStrictJsonBody(req);
            assertAllowedObjectKeys(body, new Set(['expectedRevision']), 'POST /runs/:id/pause');
            const expectedRevision = parseOptionalExpectedRevision(body);
            const run = await svc.runner.pauseRun(runId, expectedRevision);
            sendJson(res, 200, { run });
            return;
          }

          if (sub === 'resume') {
            if (method !== 'POST') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'POST 요청만 허용됩니다.' });
              return;
            }
            parseStrictQuery(rawUrl, new Set());
            const body = await readStrictJsonBody(req);
            assertAllowedObjectKeys(body, new Set(['expectedRevision']), 'POST /runs/:id/resume');
            const expectedRevision = parseOptionalExpectedRevision(body);
            const run = svc.runner.resumeRun(runId, expectedRevision);
            sendJson(res, 200, { run });
            return;
          }

          if (sub === 'cancel') {
            if (method !== 'POST') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'POST 요청만 허용됩니다.' });
              return;
            }
            parseStrictQuery(rawUrl, new Set());
            const body = await readStrictJsonBody(req);
            assertAllowedObjectKeys(body, new Set(['expectedRevision']), 'POST /runs/:id/cancel');
            const expectedRevision = parseOptionalExpectedRevision(body);
            const cancelled = await svc.runner.cancelRun(runId, expectedRevision);
            sendJson(res, 200, cancelled);
            return;
          }

          if (sub === 'branch') {
            if (method !== 'POST') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'POST 요청만 허용됩니다.' });
              return;
            }
            parseStrictQuery(rawUrl, new Set());
            const body = await readStrictJsonBody(req);
            assertAllowedObjectKeys(
              body,
              new Set([
                'genomeId',
                'parentGenomeId',
                'seed',
                'mode',
                'budgetPreset',
                'datasetId',
                'idempotencyKey',
              ]),
              'POST /runs/:id/branch',
            );
            const branched = svc.runner.branchFromRun(runId, body);
            sendJson(res, branched.replayed ? 200 : 202, branched);
            return;
          }

          if (sub === 'candidates') {
            if (method !== 'POST') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'POST 요청만 허용됩니다.' });
              return;
            }
            parseStrictQuery(rawUrl, new Set());
            const body = await readStrictJsonBody(req);
            assertAllowedObjectKeys(
              body,
              new Set(['genomeId']),
              'POST /runs/:id/candidates',
            );
            const candidate = await svc.trackPendingSave(
              evaluateAndCreateCandidate({
                store: svc.store,
                getRiskHalted,
                getWorkspaceDbPath,
                runId,
                genomeId: body.genomeId,
                computePool: svc.computePool,
                dbWriteRetry: mergedOptions.dbWriteRetry,
                ...(mergedOptions.forwardPaperDir !== undefined
                  ? { forwardPaperDir: mergedOptions.forwardPaperDir }
                  : {}),
                signal: svc.shutdownSignal,
              }),
            );
            sendJson(res, 200, { candidate });
            return;
          }
        }

        // 6. GET / POST /api/research/genomes
        if (segments.length === 1 && segments[0] === 'genomes') {
          if (method === 'GET') {
            const q = parseStrictQuery(
              rawUrl,
              new Set(['stage', 'lineageId', 'family', 'limit']),
            );
            const limit = parseOptionalIntParam(q.get('limit'), 'limit', 1, 200);
            const rawStage = q.get('stage');
            let stage: PromotionStage | undefined;
            if (rawStage !== null) {
              if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(rawStage)) {
                throw new ResearchHttpError(
                  400,
                  'INVALID_STAGE',
                  '허용되지 않는 stage 필터입니다.',
                );
              }
              stage = rawStage as PromotionStage;
            }
            const rawLineage = q.get('lineageId');
            const lineageId =
              rawLineage !== null ? assertSafeIdentifier(rawLineage, 'lineageId', 80) : undefined;
            const rawFamily = q.get('family');
            let family: StrategyFamily | undefined;
            if (rawFamily !== null) {
              if (!ALLOWED_FAMILIES.has(rawFamily)) {
                throw new ResearchHttpError(400, 'INVALID_FAMILY', '허용되지 않는 family 필터입니다.');
              }
              family = rawFamily as StrategyFamily;
            }
            sendJson(res, 200, {
              genomes: svc.store.listGenomes({ stage, lineageId, family, limit }),
            });
            return;
          }

          parseStrictQuery(rawUrl, new Set());
          const body = await readStrictJsonBody(req);
          assertAllowedObjectKeys(
            body,
            new Set(['genome', 'parentGenomeId', 'lineageId']),
            'POST /api/research/genomes',
          );
          if (!isPlainObject(body.genome)) {
            throw new ResearchHttpError(400, 'INVALID_GENOME', 'genome 필드가 필요합니다.');
          }
          const parentGenomeId =
            body.parentGenomeId === undefined || body.parentGenomeId === null
              ? undefined
              : assertSafeIdentifier(body.parentGenomeId, 'parentGenomeId', 80);
          const lineageId =
            body.lineageId === undefined
              ? undefined
              : assertSafeIdentifier(body.lineageId, 'lineageId', 80);

          const saved = svc.store.saveGenome({
            rawGenome: body.genome,
            parentGenomeId,
            lineageId,
          });
          sendJson(res, 200, { genome: saved });
          return;
        }

        // 7. GET /api/research/genomes/:id
        if (segments.length === 2 && segments[0] === 'genomes') {
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          const genomeId = assertSafeIdentifier(segments[1], 'genomeId', 80);
          const genome = svc.store.getGenomeOrThrow(genomeId);
          const children = svc.store.listChildGenomes(genomeId);
          sendJson(res, 200, { genome, children });
          return;
        }

        // 8. POST /api/research/ablation/:genomeId (GET은 0-c에서 콜드 스타트 순수 읽기로 선처리됨)
        // - Origin/X-Workbench/CSRF 가드 하에 genomeId 단위 single-flight로 계산 워커를 큐잉한다.
        // - 풀 admission 성공이 확정된 작업만 running 레지스트리에 게시하며, 포화 시 503 + Retry-After 즉시 거절한다.
        // - 서버 재시작 시 인메모리 작업 레지스트리(ablationJobs) 소실은 GET 404 status='idle'로 안전 수렴한다.
        if (segments.length === 2 && segments[0] === 'ablation') {
          parseStrictQuery(rawUrl, new Set());
          const genomeId = assertSafeIdentifier(segments[1], 'genomeId', 80);

          if (method !== 'POST') {
            sendJson(res, 405, {
              code: 'METHOD_NOT_ALLOWED',
              error: 'GET 또는 POST 요청만 허용됩니다.',
            });
            return;
          }

          const body = await readStrictJsonBody(req);
          assertAllowedObjectKeys(body, new Set(), 'POST /api/research/ablation/:genomeId');

          const emitAblationWarn = (entry: ResearchAblationWarnLogEntry): void => {
            try {
              if (mergedOptions.onWarnLog) {
                mergedOptions.onWarnLog(entry);
              } else {
                console.warn(
                  JSON.stringify({
                    level: 'warn',
                    scope: 'research.ablation',
                    ...entry,
                  }),
                );
              }
            } catch {
              // 경고 로거 오류가 요청 실패 처리를 방해하지 않도록 격리
            }
          };

          // [#393 n1] 무거운 computePool 3팔 연산 및 permit 획득 선행 전에 원시 행 무결성·손상 여부를 조기 판정
          const precheck = svc.store.inspectGenomeForAblationOrThrow(genomeId);
          if (
            !precheck.ablationStoredCorrupt &&
            !precheck.genomeStoredCorrupt &&
            precheck.record !== null &&
            precheck.record.ablation !== null
          ) {
            sendJson(res, 200, {
              genomeId: precheck.record.genomeId,
              ablation: precheck.record.ablation,
              guardrailEvidence: precheck.record.guardrailEvidence ?? [],
            });
            return;
          }

          // genomeId 단위 single-flight: 이미 실행 중인 작업이 있으면 풀 포화 여부와 무관하게 동일 jobId로 202 반환
          const existingJob = svc.ablationJobs.get(precheck.genomeId);
          if (existingJob && existingJob.status === 'running') {
            sendJson(res, 202, {
              status: 'running',
              jobId: existingJob.jobId,
              genomeId: precheck.genomeId,
            });
            return;
          }

          if (precheck.ablationStoredCorrupt) {
            const jobId = `abl-${randomUUID()}`;
            const corruptMessage =
              '저장된 ablation_json 레코드가 손상되었거나 필수 스키마를 충족하지 않아 원본 행 보존(Fail-Closed)을 위해 덮어쓰기를 중단했습니다.';
            svc.ablationJobs.set(precheck.genomeId, {
              jobId,
              genomeId: precheck.genomeId,
              status: 'failed',
              errorCode: ABLATION_STORED_CORRUPT_ERROR_CODE,
              message: corruptMessage,
              updatedAt: Date.now(),
            });
            pruneFailedAblationJobs(svc.ablationJobs);
            mergedOptions.onAblationCasResult?.({
              genomeId: precheck.genomeId,
              persisted: false,
              existingAblation: null,
              storedCorrupt: true,
            });
            emitAblationWarn({
              event: 'ablation_stored_corrupt_rejected',
              phase: 'precheck',
              genomeId: precheck.genomeId,
              jobId,
              errorCode: ABLATION_STORED_CORRUPT_ERROR_CODE,
              message: corruptMessage,
            });
            throw new ResearchHttpError(
              409,
              ABLATION_STORED_CORRUPT_ERROR_CODE,
              corruptMessage,
              {
                errorCode: ABLATION_STORED_CORRUPT_ERROR_CODE,
                genomeId: precheck.genomeId,
                jobId,
              },
            );
          }

          if (precheck.genomeStoredCorrupt || precheck.record === null) {
            const jobId = `abl-${randomUUID()}`;
            const corruptGenomeMsg = `저장된 연구 게놈 행(${precheck.genomeId})이 손상되었거나 필수 스키마를 충족하지 않아 Ablation 계산을 시작할 수 없습니다(Fail-Closed).`;
            svc.ablationJobs.set(precheck.genomeId, {
              jobId,
              genomeId: precheck.genomeId,
              status: 'failed',
              errorCode: 'GENOME_STORED_CORRUPT',
              message: corruptGenomeMsg,
              updatedAt: Date.now(),
            });
            pruneFailedAblationJobs(svc.ablationJobs);
            emitAblationWarn({
              event: 'genome_stored_corrupt_rejected',
              phase: 'precheck',
              genomeId: precheck.genomeId,
              jobId,
              errorCode: 'GENOME_STORED_CORRUPT',
              message: corruptGenomeMsg,
            });
            throw new ResearchHttpError(409, 'GENOME_STORED_CORRUPT', corruptGenomeMsg, {
              errorCode: 'GENOME_STORED_CORRUPT',
              genomeId: precheck.genomeId,
              jobId,
            });
          }

          const rec = precheck.record;

          // running 레지스트리 상한 및 풀 선행 permit 확보를 데이터셋/슬라이스 준비보다 먼저 수행
          const maxRunningJobs = svc.computePool.getTotalCapacity();
          if (countRunningAblationJobs(svc.ablationJobs) >= maxRunningJobs) {
            throw new ComputePoolOverloadedError(
              `Ablation 실행·대기 작업 상한(${maxRunningJobs}건)에 도달했습니다. 잠시 후 다시 시도하세요.`,
              DEFAULT_COMPUTE_RETRY_AFTER_SEC,
            );
          }

          const acquired = svc.computePool.tryAcquirePermit();
          if (!acquired.acquired) {
            throw acquired.error;
          }
          const permit = acquired.permit;

          let submitted: { taskId: string; promise: ReturnType<ResearchComputePool['runAblation']> };
          try {
            mergedOptions.onAblationPrepareSlice?.(rec.genomeId);
            const synth = loadSyntheticBenchmarkDataset().universe!;
            const availCodes = new Set(synth.assets.map((a) => a.code));
            const requiredCodes = collectRequiredGenomeCodes(rec.genome);
            const missingCodes = requiredCodes.filter((c) => !availCodes.has(c));
            if (missingCodes.length > 0) {
              throw new ResearchHttpError(
                422,
                'DATASET_UNIVERSE_MISMATCH',
                `미채점 게놈(${genomeId})의 대상 종목(${missingCodes.join(', ')})이 기본 합성 벤치마크 유니버스에 포함되어 있지 않습니다.`,
                {
                  errorCode: 'DATASET_UNIVERSE_MISMATCH',
                  genomeId,
                  missingCodes,
                },
              );
            }

            const totalBars = synth.dates.length;
            const holdoutBars = Math.max(25, Math.floor(totalBars * 0.2));
            const holdoutStart = totalBars - holdoutBars;
            const warmup = Math.max(
              genomeWarmup(rec.genome),
              genomeWarmup({ ...rec.genome, risk: DEFAULT_MANUAL_PRESET_RISK }),
            );
            const prefix = Math.max(0, holdoutStart - warmup - 1);
            const slice = sliceUniverseByIndex(synth, prefix, totalBars);
            const nCum = Math.max(1, svc.store.countCumulativeTrials('synthetic'));

            submitted = svc.computePool.submitAblationWithPermit(permit, {
              genomeId: rec.genomeId,
              genome: rec.genome,
              universe: slice,
              initialCapital: ABLATION_INITIAL_CAPITAL,
              seed: `ablation-view::${rec.genomeId}`,
              bootstrapB: 50,
              nBudget: 1,
              nCumulative: nCum,
              evalStartIndex: holdoutStart - prefix,
            });
          } catch (prepErr) {
            permit.release();
            throw prepErr;
          }

          const jobId = `abl-${randomUUID()}`;
          svc.ablationJobs.set(rec.genomeId, {
            jobId,
            genomeId: rec.genomeId,
            status: 'running',
            updatedAt: Date.now(),
          });

          const ablationSaveFlow = submitted.promise
            .then(async (computed) => {
              // 서비스 종료 시 커밋·결과 콜백 모두 즉시 차단
              if (svc.isClosed() || svc.shutdownSignal.aborted || svc.store.isClosed()) {
                return;
              }
              // 단일 연결 비차단 async SQL CAS (`PRAGMA busy_timeout = 0` + `BEGIN IMMEDIATE` + `WHERE ablation_json IS NULL`)
              const casResult = await svc.store.saveGenomeAblationAtomicCas({
                genomeId: rec.genomeId,
                ablation: computed.ablation,
                retry: mergedOptions.dbWriteRetry,
                signal: svc.shutdownSignal,
                beforeCommitHook: mergedOptions.beforeAblationCasCommit,
              });
              if (svc.isClosed() || svc.shutdownSignal.aborted || svc.store.isClosed()) {
                return;
              }
              mergedOptions.onAblationCasResult?.({
                genomeId: rec.genomeId,
                ...casResult,
              });
              if (!casResult.persisted && casResult.storedCorrupt) {
                // [Minor-1 Fail-Closed] WHERE ablation_json IS NULL 불변식으로 원본 손상 행을 보존하고
                // 조용한 idle 복귀 대신 failed + ABLATION_STORED_CORRUPT로 명시 표기 및 구조화된 warn 로그를 남긴다.
                const corruptMessage =
                  '저장된 ablation_json 레코드가 손상되었거나 필수 스키마를 충족하지 않아 원본 행 보존(Fail-Closed)을 위해 덮어쓰기를 중단했습니다.';
                emitAblationWarn({
                  event: 'ablation_stored_corrupt_cas_conflict',
                  phase: 'cas_commit',
                  genomeId: rec.genomeId,
                  jobId,
                  errorCode: ABLATION_STORED_CORRUPT_ERROR_CODE,
                  message: corruptMessage,
                });
                if (svc.ablationJobs.get(rec.genomeId)?.jobId === jobId) {
                  svc.ablationJobs.set(rec.genomeId, {
                    jobId,
                    genomeId: rec.genomeId,
                    status: 'failed',
                    errorCode: ABLATION_STORED_CORRUPT_ERROR_CODE,
                    message: corruptMessage,
                    updatedAt: Date.now(),
                  });
                  pruneFailedAblationJobs(svc.ablationJobs);
                }
                return;
              }
              // changes === 1(신규 저장) 및 유효 선행 커밋 승계(existingAblation !== null)만 정상 완료로 정리
              if (svc.ablationJobs.get(rec.genomeId)?.jobId === jobId) {
                svc.ablationJobs.delete(rec.genomeId);
              }
            })
            .catch((err: unknown) => {
              if (svc.isClosed() || svc.shutdownSignal.aborted) {
                return;
              }
              // 워커 예외·타임아웃·OOM 비정상 종료·큐 타임아웃·DB_BUSY·DB 식별자 불일치 시 DB 부분 쓰기 0건 및 failed 전이
              if (svc.ablationJobs.get(rec.genomeId)?.jobId === jobId) {
                const errorCode =
                  err instanceof ResearchHttpError ? err.code : 'ABLATION_COMPUTE_FAILED';
                const message =
                  err instanceof Error && err.message.length > 0
                    ? err.message
                    : 'Ablation 계산 중 오류가 발생했습니다.';
                svc.ablationJobs.set(rec.genomeId, {
                  jobId,
                  genomeId: rec.genomeId,
                  status: 'failed',
                  errorCode,
                  message,
                  updatedAt: Date.now(),
                });
                pruneFailedAblationJobs(svc.ablationJobs);
              }
            });
          void svc.trackPendingSave(ablationSaveFlow);

          sendJson(res, 202, {
            status: 'running',
            jobId,
            genomeId: rec.genomeId,
          });
          return;
        }

        // 9. GET /api/research/arena
        if (segments.length === 1 && segments[0] === 'arena') {
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          const q = parseStrictQuery(rawUrl, new Set(['limit', 'state']));
          const limit = parseOptionalIntParam(q.get('limit'), 'limit', 1, 100);
          const rawState = q.get('state');
          let state: ArenaSessionState | undefined;
          if (rawState !== null) {
            if (!(ARENA_SESSION_STATES as readonly string[]).includes(rawState)) {
              throw new ResearchHttpError(400, 'INVALID_ARENA_STATE', '유효하지 않은 state 필터입니다.');
            }
            state = rawState as ArenaSessionState;
          }
          sendJson(res, 200, {
            sessions: svc.store.listArenaSessions({ limit, state }),
          });
          return;
        }

        // 10. POST /api/research/arena/start & GET /api/research/arena/:id
        if (segments.length === 2 && segments[0] === 'arena') {
          if (segments[1] === 'start') {
            if (method !== 'POST') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'POST 요청만 허용됩니다.' });
              return;
            }
            parseStrictQuery(rawUrl, new Set());
            const body = await readStrictJsonBody(req);
            assertAllowedObjectKeys(
              body,
              new Set(['genomeIds', 'datasetId', 'speedMode', 'haltAtBarIndex']),
              'POST /api/research/arena/start',
            );
            const arena = await svc.arena.startArena(body);
            sendJson(res, 200, { arena });
            return;
          }

          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          const arenaId = assertSafeIdentifier(segments[1], 'arenaId', 80);
          const arena = svc.store.getArenaSessionOrThrow(arenaId);
          sendJson(res, 200, { arena });
          return;
        }

        // 11. POST /api/research/arena/:id/step & POST /api/research/arena/:id/cancel
        if (segments.length === 3 && segments[0] === 'arena') {
          const arenaId = assertSafeIdentifier(segments[1], 'arenaId', 80);
          const sub = segments[2];

          if (sub === 'step') {
            if (method !== 'POST') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'POST 요청만 허용됩니다.' });
              return;
            }
            parseStrictQuery(rawUrl, new Set());
            const body = await readStrictJsonBody(req);
            assertAllowedObjectKeys(
              body,
              new Set(['bars', 'expectedRevision', 'haltAtBarIndex']),
              'POST /api/research/arena/:id/step',
            );
            const arena = await svc.arena.stepArena(arenaId, body);
            sendJson(res, 200, { arena });
            return;
          }

          if (sub === 'cancel') {
            if (method !== 'POST') {
              sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'POST 요청만 허용됩니다.' });
              return;
            }
            parseStrictQuery(rawUrl, new Set());
            const body = await readStrictJsonBody(req);
            assertAllowedObjectKeys(
              body,
              new Set(['expectedRevision']),
              'POST /api/research/arena/:id/cancel',
            );
            const expectedRevision = parseOptionalExpectedRevision(body);
            const cancelled = svc.arena.cancelArena(arenaId, expectedRevision);
            sendJson(res, 200, cancelled);
            return;
          }
        }

        // 12. GET /api/research/candidates
        if (segments.length === 1 && segments[0] === 'candidates') {
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          const q = parseStrictQuery(rawUrl, new Set(['limit', 'eligible']));
          const limit = parseOptionalIntParam(q.get('limit'), 'limit', 1, 100);
          const rawEligible = q.get('eligible');
          let eligible: boolean | undefined;
          if (rawEligible !== null) {
            if (rawEligible !== 'true' && rawEligible !== 'false') {
              throw new ResearchHttpError(
                400,
                'INVALID_QUERY',
                "eligible 파라미터는 'true' 또는 'false'여야 합니다.",
              );
            }
            eligible = rawEligible === 'true';
          }
          sendJson(res, 200, {
            candidates: svc.store.listCandidates({ limit, eligible }),
          });
          return;
        }

        // 13. GET /api/research/rsi-runs
        if (segments.length === 1 && segments[0] === 'rsi-runs') {
          if (method !== 'GET') {
            sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', error: 'GET 요청만 허용됩니다.' });
            return;
          }
          parseStrictQuery(rawUrl, new Set());
          const runs = readLocalRsiRuns({ rsiDir: mergedOptions.rsiDir });
          sendJson(res, 200, { runs });
          return;
        }

        // 14. GET / POST /api/research/corporate-actions
        if (segments.length === 1 && segments[0] === 'corporate-actions') {
          if (method === 'GET') {
            const q = parseStrictQuery(
              rawUrl,
              new Set(['code', 'asOf', 'version', 'limit', 'activeOnly']),
            );
            const rawCode = q.get('code');
            let code: string | undefined;
            if (rawCode !== null) {
              try {
                code = assertCorporateActionSymbolCode(rawCode, 'code');
              } catch (err) {
                throw new ResearchHttpError(
                  400,
                  'INVALID_CORPORATE_ACTION_CODE',
                  err instanceof Error ? err.message : '유효하지 않은 종목코드입니다.',
                );
              }
            }

            const rawAsOf = q.get('asOf');
            let asOf: string | undefined;
            if (rawAsOf !== null) {
              try {
                asOf = normalizeToIsoDate(rawAsOf, 'asOf');
              } catch {
                throw new ResearchHttpError(
                  400,
                  'INVALID_CORPORATE_ACTION_DATE',
                  '유효하지 않은 기준일(asOf)입니다.',
                );
              }
            }

            const version = parseOptionalIntParam(q.get('version'), 'version', 1, 1_000_000);
            const limit = parseOptionalIntParam(q.get('limit'), 'limit', 1, 1_000);
            const rawActiveOnly = q.get('activeOnly');
            let activeOnly: boolean | undefined;
            if (rawActiveOnly !== null) {
              if (rawActiveOnly !== 'true' && rawActiveOnly !== 'false') {
                throw new ResearchHttpError(
                  400,
                  'INVALID_QUERY',
                  "activeOnly 파라미터는 'true' 또는 'false'여야 합니다.",
                );
              }
              activeOnly = rawActiveOnly === 'true';
            }

            const latestVersion = svc.store.getLatestCorporateActionLedgerVersion();
            let selectedVersion = latestVersion;
            if (version !== undefined) {
              selectedVersion = svc.store.getCorporateActionLedgerVersion(version);
              if (!selectedVersion) {
                throw new ResearchHttpError(
                  404,
                  'CORPORATE_ACTION_VERSION_NOT_FOUND',
                  `기업행위 원장 버전(${version})을 찾을 수 없습니다.`,
                );
              }
            }

            // 단일 스캔: listCorporateActionEvents를 최대 1회만 호출해 events와 activeEventCount를 동시에 산출
            let events: CorporateActionEventRecord[] = [];
            let activeEventCount = 0;
            if (selectedVersion !== null) {
              const applyLimit = (
                rows: CorporateActionEventRecord[],
              ): CorporateActionEventRecord[] => {
                if (limit === undefined) return rows;
                const cap = Math.max(1, Math.min(2_000, Math.floor(limit)));
                return rows.slice(0, cap);
              };

              if (activeOnly || asOf !== undefined) {
                const activeEvents = svc.store.listCorporateActionEvents({
                  code,
                  maxLedgerVersion: selectedVersion.version,
                  asOf,
                  activeOnly: true,
                });
                activeEventCount = activeEvents.length;
                events = applyLimit(activeEvents);
              } else {
                const allEvents = svc.store.listCorporateActionEvents({
                  code,
                  maxLedgerVersion: selectedVersion.version,
                  activeOnly: false,
                });
                events = applyLimit(allEvents);
                activeEventCount = resolveActiveCorporateActionEvents(allEvents, {
                  code,
                  enforceAnnounceLeExDate: true,
                }).length;
              }
            }

            sendJson(res, 200, {
              ruleVersion: selectedVersion?.ruleVersion ?? CORPORATE_ACTION_RULE_VERSION,
              latestVersion,
              selectedVersion,
              coverage: selectedVersion?.coverage ?? { symbols: [] },
              crossCheckReport: selectedVersion?.crossCheckReport ?? null,
              events,
              activeEventCount,
              totalEventCount: svc.store.countCorporateActionEvents(),
            });
            return;
          }

          const q = parseStrictQuery(rawUrl, new Set(['dryRun']));
          const rawDryRun = q.get('dryRun');
          if (rawDryRun !== null && rawDryRun !== 'true' && rawDryRun !== 'false') {
            throw new ResearchHttpError(
              400,
              'INVALID_QUERY',
              "dryRun 파라미터는 'true' 또는 'false'여야 합니다.",
            );
          }
          const dryRun = rawDryRun === 'true';
          const body = await readStrictJsonBody(req);
          const imported = svc.store.importCorporateActions(body, { dryRun });
          sendJson(res, 200, imported);
          return;
        }

        sendJson(res, 404, {
          code: 'RESEARCH_ROUTE_NOT_FOUND',
          error: '지원하지 않는 연구 API 경로입니다.',
        });
      } catch (err) {
        if (err instanceof ResearchHttpError) {
          const retryAfterRaw =
            err instanceof ComputePoolOverloadedError
              ? err.retryAfterSec
              : typeof err.details?.retryAfterSec === 'number' &&
                  Number.isFinite(err.details.retryAfterSec)
                ? Math.max(1, Math.ceil(err.details.retryAfterSec))
                : undefined;
          sendJson(
            res,
            err.status,
            {
              code: err.code,
              error: err.message,
              ...(err.details ?? {}),
            },
            retryAfterRaw !== undefined ? { 'Retry-After': String(retryAfterRaw) } : undefined,
          );
          return;
        }
        sendJson(res, 500, {
          code: 'RESEARCH_INTERNAL_ERROR',
          error: '연구 요청 처리 중 내부 오류가 발생했습니다.',
        });
      }
    },
  };
}
