/**
 * 연구 라운드 워커 오케스트레이터(`server/research/research-runner.ts`).
 * - `.js`(빌드 산출물) 및 `.ts`(Node 24 직접 실행) 양쪽 환경에서 워커 경로를 자동 해석한다.
 * - 워커 스레드 생성 시 `{ env: { NODE_ENV }, resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 } }`만
 *   주입하여 호스트 비밀값·브로커 자격증명·DB 핸들 노출과 메모리 폭주를 원천 차단한다.
 * - 모든 `worker.terminate()` 및 타임아웃 비동기 정리를 `terminatingPromises`로 추적해 `dispose()`가 전수 `await`한다.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import {
  loadResearchDatasetById,
  parseResearchDatasetId,
} from './datasets.ts';
import {
  DEFAULT_BASELINE_GENOME_ID,
  QUEUED_ORPHAN_GRACE_MS,
  type ResearchStore,
} from './research-store.ts';
import type {
  MainToWorkerMessage,
  WorkerInitData,
  WorkerToMainMessage,
} from './research-worker.ts';
import {
  RESEARCH_BUDGET_PRESETS,
  RESEARCH_RUN_MODES,
  ResearchHttpError,
  assertSafeIdentifier,
  canonicalJsonSha256,
  type ResearchBudgetPreset,
  type ResearchDatasetId,
  type ResearchRunMode,
  type ResearchRunRecord,
} from './types.ts';

export { QUEUED_ORPHAN_GRACE_MS };

const DEFAULT_RUN_TIMEOUT_MS = 60_000;
const DEFAULT_LEASE_MS = 60_000;

export const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 64,
} as const;

/**
 * 호스트 환경변수를 일절 상속하지 않는 격리 워커 생성 옵션을 구성한다.
 */
export function buildIsolatedWorkerOptions<T = WorkerInitData>(
  nodeEnv: string,
  initData: T,
): WorkerOptions {
  const safeNodeEnv =
    typeof nodeEnv === 'string' && nodeEnv.trim().length > 0 ? nodeEnv.trim() : 'production';
  return {
    env: { NODE_ENV: safeNodeEnv },
    execArgv: ['--no-warnings'],
    resourceLimits: {
      maxOldGenerationSizeMb: WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb,
      maxYoungGenerationSizeMb: WORKER_RESOURCE_LIMITS.maxYoungGenerationSizeMb,
    },
    workerData: initData,
  };
}

/**
 * 현재 모듈 위치 기준으로 컴파일 산출물(`<baseName>.js`) 우선,
 * 없으면 TypeScript 원본(`<baseName>.ts`) URL을 반환한다.
 */
export function resolveResearchWorkerScriptUrl(
  baseName: 'research-worker' | 'compute-worker',
): URL {
  const jsUrl = new URL(`./${baseName}.js`, import.meta.url);
  if (existsSync(fileURLToPath(jsUrl))) {
    return jsUrl;
  }
  const tsUrl = new URL(`./${baseName}.ts`, import.meta.url);
  if (existsSync(fileURLToPath(tsUrl))) {
    return tsUrl;
  }
  throw new ResearchHttpError(
    500,
    'WORKER_SCRIPT_MISSING',
    `${baseName} 실행 스크립트를 찾을 수 없습니다.`,
  );
}

/**
 * 현재 모듈 위치 기준으로 컴파일 산출물(`research-worker.js`) 우선,
 * 없으면 TypeScript 원본(`research-worker.ts`) URL을 반환한다.
 */
export function resolveWorkerScriptUrl(): URL {
  return resolveResearchWorkerScriptUrl('research-worker');
}

export interface ResearchRunnerOptions {
  store: ResearchStore;
  getWorkspaceDbPath: () => string;
  nodeEnv?: string;
  runTimeoutMs?: number;
  leaseMs?: number;
  sweepIntervalMs?: number;
  iterationDelayMs?: number;
  resolveWorkerUrl?: () => URL;
  onWorkerSpawned?: (info: { runId: string; options: WorkerOptions }) => void;
}

export interface StartResearchRunInput {
  datasetId?: unknown;
  seed?: unknown;
  mode?: unknown;
  budgetPreset?: unknown;
  parentGenomeId?: unknown;
  idempotencyKey?: unknown;
}

export interface BranchResearchRunInput {
  genomeId?: unknown;
  parentGenomeId?: unknown;
  seed?: unknown;
  mode?: unknown;
  budgetPreset?: unknown;
  datasetId?: unknown;
  idempotencyKey?: unknown;
}

interface ActiveWorkerHandle {
  runId: string;
  fencingToken: number;
  worker: Worker;
  timeoutId: ReturnType<typeof setTimeout>;
  heartbeatId: ReturnType<typeof setInterval>;
  terminating: boolean;
  completionPromise: Promise<void>;
}

/**
 * 연구 라운드 수명주기 및 `worker_threads` 실행 관리자.
 */
export class ResearchRunner {
  private readonly store: ResearchStore;
  private readonly getWorkspaceDbPath: () => string;
  private readonly nodeEnv: string;
  private readonly runTimeoutMs: number;
  private readonly leaseMs: number;
  private readonly iterationDelayMs: number;
  private readonly resolveWorkerUrl: () => URL;
  private readonly onWorkerSpawned?: (info: { runId: string; options: WorkerOptions }) => void;
  private readonly activeWorkers = new Map<string, ActiveWorkerHandle>();
  private readonly terminatingPromises = new Set<Promise<void>>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(options: ResearchRunnerOptions) {
    this.store = options.store;
    this.getWorkspaceDbPath = options.getWorkspaceDbPath;
    this.nodeEnv =
      options.nodeEnv && options.nodeEnv.trim().length > 0
        ? options.nodeEnv.trim()
        : 'production';
    this.runTimeoutMs = Math.max(50, Math.floor(options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS));
    this.leaseMs = Math.max(50, Math.floor(options.leaseMs ?? DEFAULT_LEASE_MS));
    this.iterationDelayMs = Math.max(0, Math.floor(options.iterationDelayMs ?? 0));
    this.resolveWorkerUrl = options.resolveWorkerUrl ?? resolveWorkerScriptUrl;
    this.onWorkerSpawned = options.onWorkerSpawned;

    // 부팅 시 만료된 running 및 유예 경과 고아 queued run만 안전 회수 (타 인스턴스 유효 lease 및 신규 queued 보존)
    this.store.reclaimExpiredAndOrphanRuns();

    const sweepMs = Math.max(
      50,
      Math.floor(options.sweepIntervalMs ?? Math.min(5_000, Math.max(100, Math.floor(this.leaseMs / 2)))),
    );
    this.sweepTimer = setInterval(() => {
      if (this.disposed || this.store.isClosed()) return;
      try {
        this.reclaimAndEvictStaleHandles();
      } catch {
        // 종료 경합 중 청소 예외 무시
      }
    }, sweepMs);
    this.sweepTimer.unref?.();
  }

  private reclaimAndEvictStaleHandles(): number {
    const reclaimed = this.store.reclaimExpiredAndOrphanRuns();
    for (const [runId, handle] of this.activeWorkers.entries()) {
      if (handle.terminating) continue;
      const cur = this.store.getRun(runId);
      if (!cur || cur.state !== 'running' || cur.fencingToken !== handle.fencingToken) {
        handle.terminating = true;
        this.clearHandleTimers(handle);
        this.activeWorkers.delete(runId);
        void this.terminateWorkerTracked(handle.worker);
      }
    }
    return reclaimed;
  }

  getPendingTerminationCount(): number {
    return this.terminatingPromises.size;
  }

  private trackTerminationPromise(promise: Promise<void>): Promise<void> {
    const tracked = promise
      .catch(() => {
        // 미처리 rejection 원천 차단
      })
      .finally(() => {
        this.terminatingPromises.delete(tracked);
      });
    this.terminatingPromises.add(tracked);
    return tracked;
  }

  private terminateWorkerTracked(worker: Worker): Promise<void> {
    return this.trackTerminationPromise(
      (async () => {
        try {
          await worker.terminate();
        } catch {
          // 이미 종료된 워커 예외 무시
        }
      })(),
    );
  }

  private clearHandleTimers(handle: Pick<ActiveWorkerHandle, 'timeoutId' | 'heartbeatId'>): void {
    clearTimeout(handle.timeoutId);
    clearInterval(handle.heartbeatId);
  }

  private normalizeStartParams(input: StartResearchRunInput): {
    datasetId: ResearchDatasetId;
    seed: string;
    mode: ResearchRunMode;
    budgetPreset: ResearchBudgetPreset;
    parentGenomeId: string;
    idempotencyKey: string | null;
  } {
    const datasetId =
      input.datasetId === undefined
        ? 'synthetic-regime-benchmark'
        : parseResearchDatasetId(input.datasetId);

    const seed =
      input.seed === undefined ? 'krx-research-v1' : assertSafeIdentifier(input.seed, 'seed', 80);

    const rawMode = input.mode ?? 'evolution';
    if (
      typeof rawMode !== 'string' ||
      !(RESEARCH_RUN_MODES as readonly string[]).includes(rawMode)
    ) {
      throw new ResearchHttpError(
        400,
        'INVALID_MODE',
        `지원하지 않는 mode입니다. 허용 목록: ${RESEARCH_RUN_MODES.join(', ')}`,
      );
    }
    const mode = rawMode as ResearchRunMode;

    const rawBudget = input.budgetPreset ?? 'quick';
    if (
      typeof rawBudget !== 'string' ||
      !(RESEARCH_BUDGET_PRESETS as readonly string[]).includes(rawBudget)
    ) {
      throw new ResearchHttpError(
        400,
        'INVALID_BUDGET_PRESET',
        `지원하지 않는 budgetPreset입니다. 허용 목록: ${RESEARCH_BUDGET_PRESETS.join(', ')}`,
      );
    }
    const budgetPreset = rawBudget as ResearchBudgetPreset;

    const parentGenomeId =
      input.parentGenomeId === undefined || input.parentGenomeId === null
        ? DEFAULT_BASELINE_GENOME_ID
        : assertSafeIdentifier(input.parentGenomeId, 'parentGenomeId', 80);

    const idempotencyKey =
      input.idempotencyKey === undefined || input.idempotencyKey === null
        ? null
        : assertSafeIdentifier(input.idempotencyKey, 'idempotencyKey', 120);

    return {
      datasetId,
      seed,
      mode,
      budgetPreset,
      parentGenomeId,
      idempotencyKey,
    };
  }

  /**
   * 신규 연구 라운드를 생성(또는 멱등 재응답)하고 백그라운드 워커를 기동한다.
   */
  startRun(input: StartResearchRunInput): { run: ResearchRunRecord; replayed: boolean } {
    if (this.disposed) {
      throw new ResearchHttpError(503, 'SERVICE_DISPOSED', '연구 서비스가 종료 중입니다.');
    }

    // 신규 실행 요청 진입 시 만료 lease running 및 유예 경과 고아 queued를 선회수해 429 영구 고착 방지
    this.reclaimAndEvictStaleHandles();

    const params = this.normalizeStartParams(input);
    const parentGenomeRec = this.store.getGenomeOrThrow(params.parentGenomeId);
    const dataset = loadResearchDatasetById(params.datasetId, this.getWorkspaceDbPath());

    const { sha256: requestHash } = canonicalJsonSha256({
      datasetId: params.datasetId,
      seed: params.seed,
      mode: params.mode,
      budgetPreset: params.budgetPreset,
      parentGenomeId: params.parentGenomeId,
    });

    const created = this.store.createOrReplayRun({
      idempotencyKey: params.idempotencyKey,
      requestHash,
      datasetId: params.datasetId,
      datasetKind: dataset.summary.datasetKind,
      datasetSha: dataset.summary.datasetSha,
      seed: params.seed,
      mode: params.mode,
      budgetPreset: params.budgetPreset,
      parentGenomeId: parentGenomeRec.genomeId,
      lineageId: parentGenomeRec.lineageId,
      config: {
        datasetId: params.datasetId,
        seed: params.seed,
        mode: params.mode,
        budgetPreset: params.budgetPreset,
        parentGenomeId: parentGenomeRec.genomeId,
      },
    });

    if (!created.replayed) {
      this.spawnWorkerForRun(created.run.id);
    }

    return {
      run: this.store.getRun(created.run.id) ?? created.run,
      replayed: created.replayed,
    };
  }

  /**
   * 기존 라운드(또는 지정 계통 노드)에서 Stepping Stone 자식 분기 라운드를 시작한다.
   */
  branchFromRun(
    sourceRunId: string,
    input: BranchResearchRunInput,
  ): {
    run: ResearchRunRecord;
    parentGenomeId: string;
    lineageId: string;
    replayed: boolean;
  } {
    const sourceRun = this.store.getRunOrThrow(sourceRunId);
    const rawTargetGenomeId =
      input.genomeId ??
      input.parentGenomeId ??
      sourceRun.summary?.championGenomeId ??
      sourceRun.progress.championGenomeId ??
      sourceRun.parentGenomeId ??
      DEFAULT_BASELINE_GENOME_ID;

    const targetGenomeId = assertSafeIdentifier(rawTargetGenomeId, 'genomeId', 80);
    const parentGenomeRec = this.store.getGenomeOrThrow(targetGenomeId);

    const seed =
      input.seed !== undefined
        ? assertSafeIdentifier(input.seed, 'seed', 80)
        : `${sourceRun.seed.slice(0, 56)}-br-${sourceRun.revision}`;

    const started = this.startRun({
      datasetId: input.datasetId ?? sourceRun.datasetId,
      seed,
      mode: input.mode ?? sourceRun.mode,
      budgetPreset: input.budgetPreset ?? sourceRun.budgetPreset,
      parentGenomeId: parentGenomeRec.genomeId,
      idempotencyKey: input.idempotencyKey,
    });

    return {
      run: started.run,
      parentGenomeId: parentGenomeRec.genomeId,
      lineageId: parentGenomeRec.lineageId,
      replayed: started.replayed,
    };
  }

  async pauseRun(runId: string, expectedRevision?: number): Promise<ResearchRunRecord> {
    const paused = this.store.pauseRun(runId, expectedRevision);
    await this.stopWorkerIfActive(runId, 'pause');
    return this.store.getRun(runId) ?? paused;
  }

  /**
   * 일시정지된 라운드를 재개하기 전 `run.datasetSha`와 재로드된 데이터셋 SHA의 일치를 검증한다.
   * 불일치 시 즉시 `409 DATASET_SHA_DRIFT_ON_RESUME`로 거부한다.
   */
  resumeRun(runId: string, expectedRevision?: number): ResearchRunRecord {
    const existing = this.store.getRunOrThrow(runId);
    if (expectedRevision !== undefined && expectedRevision !== existing.revision) {
      throw new ResearchHttpError(
        409,
        'REVISION_CONFLICT',
        `expectedRevision(${expectedRevision})이 현재 revision(${existing.revision})과 일치하지 않습니다.`,
        { expectedRevision, currentRevision: existing.revision },
      );
    }
    if (existing.state !== 'paused') {
      throw new ResearchHttpError(
        409,
        'INVALID_RUN_STATE_TRANSITION',
        `현재 상태('${existing.state}')에서는 재개할 수 없습니다.`,
      );
    }

    const reloaded = loadResearchDatasetById(existing.datasetId, this.getWorkspaceDbPath(), {
      bypassCache: true,
    });
    if (reloaded.summary.datasetSha !== existing.datasetSha) {
      throw new ResearchHttpError(
        409,
        'DATASET_SHA_DRIFT_ON_RESUME',
        `재개 시점 데이터셋 SHA(${String(reloaded.summary.datasetSha)})가 라운드 시작 시점 SHA(${String(existing.datasetSha)})와 일치하지 않습니다.`,
        {
          expectedDatasetSha: existing.datasetSha,
          actualDatasetSha: reloaded.summary.datasetSha,
        },
      );
    }

    const resumed = this.store.resumeRun(runId, expectedRevision);
    this.spawnWorkerForRun(resumed.id);
    return this.store.getRun(resumed.id) ?? resumed;
  }

  async cancelRun(
    runId: string,
    expectedRevision?: number,
  ): Promise<{ run: ResearchRunRecord; replayed: boolean }> {
    const cancelled = this.store.cancelRun(runId, expectedRevision);
    if (!cancelled.replayed) {
      await this.stopWorkerIfActive(runId, 'cancel');
    }
    return {
      run: this.store.getRun(runId) ?? cancelled.run,
      replayed: cancelled.replayed,
    };
  }

  private async stopWorkerIfActive(runId: string, reason: 'pause' | 'cancel'): Promise<void> {
    const active = this.activeWorkers.get(runId);
    if (!active) return;
    active.terminating = true;
    this.clearHandleTimers(active);
    this.activeWorkers.delete(runId);

    try {
      active.worker.postMessage({
        type: 'CONTROL_STOP',
        reason,
      } satisfies MainToWorkerMessage);
    } catch {
      // 이미 종료된 포트 무시
    }

    await this.terminateWorkerTracked(active.worker);
  }

  private spawnWorkerForRun(runId: string): void {
    const leased = this.store.acquireRunLease(runId, this.leaseMs);
    if (!leased) return;

    let worker: Worker | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let heartbeatId: ReturnType<typeof setInterval> | null = null;

    try {
      const rootParentId = leased.parentGenomeId ?? DEFAULT_BASELINE_GENOME_ID;
      const rootParentRec = this.store.getGenomeOrThrow(rootParentId);

      const checkpointChampId =
        leased.checkpoint?.currentChampionGenomeId ?? leased.progress.championGenomeId;
      const currentChampRec = this.store.getGenome(checkpointChampId) ?? rootParentRec;

      const lineageId =
        typeof leased.config.lineageId === 'string' && leased.config.lineageId.length > 0
          ? leased.config.lineageId
          : rootParentRec.lineageId;

      const loadedDataset =
        leased.datasetId === 'observed-daily-local'
          ? loadResearchDatasetById('observed-daily-local', this.getWorkspaceDbPath(), {
              bypassCache: leased.checkpoint !== null,
            })
          : null;

      if (
        leased.checkpoint !== null &&
        leased.datasetId === 'observed-daily-local' &&
        (loadedDataset?.summary.datasetSha ?? null) !== leased.datasetSha
      ) {
        throw new ResearchHttpError(
          409,
          'DATASET_SHA_DRIFT_ON_RESUME',
          '재개 워커 기동 시점 데이터셋 SHA 불일치가 감지되었습니다.',
        );
      }

      const otherRunPriorTrialsCount = this.store.countPriorTrialsExcludingRun(leased.id);
      const currentRunScoredTrialsCount = this.store
        .listTrialsForRun(leased.id)
        .filter((t) => t.status === 'scored').length;
      const resolvedInitialPriorTrials =
        leased.checkpoint !== null &&
        typeof leased.checkpoint.initialPriorTrials === 'number' &&
        Number.isFinite(leased.checkpoint.initialPriorTrials) &&
        leased.checkpoint.initialPriorTrials >= 0
          ? Math.floor(leased.checkpoint.initialPriorTrials)
          : otherRunPriorTrialsCount;

      // 전역 research_genomes.latest_metrics_json 점수를 절대 주입하지 않음 (체크포인트 복원 또는 현재 데이터셋 직접 재평가만 허용)
      const initData: WorkerInitData = {
        runId: leased.id,
        fencingToken: leased.fencingToken,
        nodeEnv: this.nodeEnv,
        datasetId: leased.datasetId,
        datasetKind: loadedDataset?.summary.datasetKind ?? leased.datasetKind,
        observedUniverse: loadedDataset?.universe ?? null,
        observedTradingDays: loadedDataset?.summary.tradingDays ?? 0,
        seed: leased.seed,
        mode: leased.mode,
        budgetPreset: leased.budgetPreset,
        lineageId,
        rootParentGenome: rootParentRec.genome,
        currentChampionGenome: currentChampRec.genome,
        checkpoint: leased.checkpoint,
        initialPriorTrials: resolvedInitialPriorTrials,
        priorRunTrialsCount: otherRunPriorTrialsCount,
        currentRunScoredTrialsCount,
        iterationDelayMs: this.iterationDelayMs,
      };

      const workerUrl = this.resolveWorkerUrl();
      const workerOptions = buildIsolatedWorkerOptions(this.nodeEnv, initData);
      worker = new Worker(workerUrl, workerOptions);
      this.onWorkerSpawned?.({ runId: leased.id, options: workerOptions });

      let settleCompletion!: () => void;
      const completionPromise = new Promise<void>((resolve) => {
        settleCompletion = resolve;
      });

      const heartbeatIntervalMs = Math.max(30, Math.floor(this.leaseMs / 3));
      heartbeatId = setInterval(() => {
        const active = this.activeWorkers.get(leased.id);
        if (!active || active.fencingToken !== leased.fencingToken || active.terminating || this.disposed) {
          return;
        }
        try {
          if (!this.store.isClosed()) {
            const renewed = this.store.renewRunLease({
              runId: leased.id,
              fencingToken: leased.fencingToken,
              leaseMs: this.leaseMs,
            });
            if (!renewed) {
              active.terminating = true;
              this.clearHandleTimers(active);
              this.activeWorkers.delete(leased.id);
              void this.terminateWorkerTracked(active.worker);
            }
          }
        } catch {
          // 종료 경합 중 heartbeat 예외 무시
        }
      }, heartbeatIntervalMs);
      heartbeatId.unref?.();

      timeoutId = setTimeout(() => {
        const handleRef = this.activeWorkers.get(runId);
        if (!handleRef || handleRef.fencingToken !== leased.fencingToken || handleRef.terminating) {
          return;
        }
        handleRef.terminating = true;
        this.clearHandleTimers(handleRef);
        this.activeWorkers.delete(runId);

        void this.trackTerminationPromise(
          (async () => {
            try {
              await this.terminateWorkerTracked(handleRef.worker);
              if (!this.store.isClosed()) {
                this.store.failRun({
                  runId: leased.id,
                  fencingToken: leased.fencingToken,
                  errorCode: 'TIMEOUT',
                  message: `연구 워커 제한 시간(${this.runTimeoutMs}ms)을 초과하여 안전 종료했습니다.`,
                });
              }
            } catch {
              // dispose() 중 DB 닫힘이나 경합으로 인한 미처리 rejection 원천 차단
            } finally {
              settleCompletion();
            }
          })(),
        );
      }, this.runTimeoutMs);
      timeoutId.unref?.();

      const activeWorker = worker;
      const handle: ActiveWorkerHandle = {
        runId: leased.id,
        fencingToken: leased.fencingToken,
        worker: activeWorker,
        timeoutId,
        heartbeatId,
        terminating: false,
        completionPromise,
      };
      this.activeWorkers.set(leased.id, handle);

      activeWorker.on('message', (msg: WorkerToMainMessage) => {
        if (handle.terminating || this.disposed || this.store.isClosed()) return;

        try {
          if (msg.type === 'REGISTER_TRIAL') {
            const reg = this.store.registerTrialBeforeEval({
              runId: leased.id,
              fencingToken: leased.fencingToken,
              iteration: msg.iteration,
              trialKey: msg.trialKey,
              lineageId,
              genome: msg.genome,
              genomeId: msg.genomeId,
              parentGenomeId: msg.parentGenomeId,
              family: msg.family,
              unconstrained: msg.unconstrained,
              leaseMs: this.leaseMs,
            });
            activeWorker.postMessage({
              type: 'TRIAL_REGISTERED',
              requestId: msg.requestId,
              allowed: reg.allowed,
              trialId: reg.trialId,
              cumulativeTrials: reg.cumulativeTrials,
              reusedScoredTrial: reg.reusedScoredTrial ?? null,
            } satisfies MainToWorkerMessage);
            return;
          }

          if (msg.type === 'SCORE_TRIAL') {
            const scored = this.store.scoreRegisteredTrial({
              runId: leased.id,
              fencingToken: leased.fencingToken,
              trialId: msg.trialId,
              lineageId,
              genome: msg.genome,
              parentGenomeId: msg.parentGenomeId,
              trainScore: msg.trainScore,
              holdoutScore: msg.holdoutScore,
              evaluation: msg.evaluation,
              ablation: msg.ablation,
              guardrailEvidence: msg.guardrailEvidence,
              wfo: msg.wfo,
              cpcv: msg.cpcv,
              stress: msg.stress,
              trialEvidence: msg.trialEvidence,
              checkpoint: msg.checkpoint,
            });
            activeWorker.postMessage({
              type: 'TRIAL_SCORED',
              requestId: msg.requestId,
              continueRun: scored,
            } satisfies MainToWorkerMessage);
            return;
          }

          if (msg.type === 'ITERATION_RESULT') {
            const saved = this.store.recordScoredIteration({
              runId: leased.id,
              fencingToken: leased.fencingToken,
              trialId: msg.trialId,
              iteration: msg.iteration,
              hypothesis: msg.hypothesis,
              lineageId,
              genome: msg.genome,
              parentGenomeId: msg.parentGenomeId,
              trainScore: msg.trainScore,
              holdoutScore: msg.holdoutScore,
              evaluation: msg.evaluation,
              ablation: msg.ablation,
              guardrailEvidence: msg.guardrailEvidence,
              wfo: msg.wfo,
              cpcv: msg.cpcv,
              stress: msg.stress,
              trialEvidence: msg.trialEvidence,
              checkpoint: msg.checkpoint,
              acceptedAsChampion: msg.acceptedAsChampion,
              championGenomeId: msg.championGenomeId,
              championScore: msg.championScore,
              championDeterministicHash: msg.championDeterministicHash,
            });
            activeWorker.postMessage({
              type: 'ITERATION_ACK',
              requestId: msg.requestId,
              continueRun: saved,
            } satisfies MainToWorkerMessage);
            return;
          }

          if (msg.type === 'RUN_INSUFFICIENT_DATA') {
            handle.terminating = true;
            this.clearHandleTimers(handle);
            this.activeWorkers.delete(leased.id);
            const nCum = Math.max(1, this.store.countCumulativeTrials());
            this.store.completeRun({
              runId: leased.id,
              fencingToken: leased.fencingToken,
              datasetSha: msg.datasetSha,
              summary: { ...msg.summary, nCumulative: nCum },
              errorCode: 'INSUFFICIENT_DATA',
              diagnosticEvent: {
                eventType: 'DIAGNOSTIC_INSUFFICIENT_DATA',
                payload: msg.diagnosticPayload,
              },
            });
            activeWorker.unref();
            settleCompletion();
            return;
          }

          if (msg.type === 'RUN_FINISHED') {
            handle.terminating = true;
            this.clearHandleTimers(handle);
            this.activeWorkers.delete(leased.id);
            const actualNCum = Math.max(
              msg.summary.nBudget,
              msg.summary.nCumulative,
              this.store.countCumulativeTrials(),
            );
            this.store.completeRun({
              runId: leased.id,
              fencingToken: leased.fencingToken,
              datasetSha: msg.datasetSha,
              summary: { ...msg.summary, nCumulative: actualNCum },
            });
            activeWorker.unref();
            settleCompletion();
            return;
          }

          if (msg.type === 'RUN_STOPPED') {
            handle.terminating = true;
            this.clearHandleTimers(handle);
            this.activeWorkers.delete(leased.id);
            activeWorker.unref();
            settleCompletion();
            return;
          }

          if (msg.type === 'WORKER_ERROR') {
            handle.terminating = true;
            this.clearHandleTimers(handle);
            this.activeWorkers.delete(leased.id);
            this.store.failRun({
              runId: leased.id,
              fencingToken: leased.fencingToken,
              errorCode: msg.errorCode || 'WORKER_EXECUTION_ERROR',
              message: msg.message,
            });
            activeWorker.unref();
            settleCompletion();
          }
        } catch (err) {
          handle.terminating = true;
          this.clearHandleTimers(handle);
          this.activeWorkers.delete(leased.id);
          try {
            if (!this.store.isClosed()) {
              this.store.failRun({
                runId: leased.id,
                fencingToken: leased.fencingToken,
                errorCode: 'RUNNER_PERSIST_ERROR',
                message: err instanceof Error ? err.message : String(err),
              });
            }
          } catch {
            // DB 닫힘 무시
          }
          void this.terminateWorkerTracked(activeWorker);
          settleCompletion();
        }
      });

      activeWorker.on('error', (err) => {
        if (handle.terminating || this.disposed || this.store.isClosed()) return;
        handle.terminating = true;
        this.clearHandleTimers(handle);
        this.activeWorkers.delete(leased.id);
        try {
          this.store.failRun({
            runId: leased.id,
            fencingToken: leased.fencingToken,
            errorCode: 'WORKER_THREAD_CRASH',
            message: err instanceof Error ? err.message : String(err),
          });
        } catch {
          // DB 닫힘 무시
        }
        settleCompletion();
      });

      activeWorker.on('exit', (code) => {
        this.clearHandleTimers(handle);
        if (this.activeWorkers.get(leased.id)?.fencingToken === leased.fencingToken) {
          this.activeWorkers.delete(leased.id);
          if (!handle.terminating && code !== 0 && !this.store.isClosed()) {
            try {
              this.store.failRun({
                runId: leased.id,
                fencingToken: leased.fencingToken,
                errorCode: 'WORKER_ABNORMAL_EXIT',
                message: `워커 스레드가 비정상 종료되었습니다(exitCode=${code}).`,
              });
            } catch {
              // DB 닫힘 무시
            }
          }
        }
        settleCompletion();
      });
    } catch (spawnErr) {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (heartbeatId !== null) clearInterval(heartbeatId);
      this.activeWorkers.delete(leased.id);
      if (worker !== null) {
        void this.terminateWorkerTracked(worker);
      }
      if (!this.store.isClosed()) {
        this.store.failRun({
          runId: leased.id,
          fencingToken: leased.fencingToken,
          errorCode: 'SPAWN_FAILED',
          message: spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
        });
      }
      if (spawnErr instanceof ResearchHttpError) {
        throw spawnErr;
      }
      throw new ResearchHttpError(
        500,
        'SPAWN_FAILED',
        `연구 워커 기동에 실패했습니다: ${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`,
      );
    }
  }

  /**
   * 실행 중이거나 종료 중인 모든 워커 스레드의 `terminate()` 완료를 전수 `await`한다.
   */
  async dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      clearInterval(this.sweepTimer);
      const handles = [...this.activeWorkers.values()];
      this.activeWorkers.clear();

      for (const h of handles) {
        h.terminating = true;
        this.clearHandleTimers(h);
        void this.terminateWorkerTracked(h.worker);
      }
    }

    while (this.terminatingPromises.size > 0) {
      const snapshot = [...this.terminatingPromises];
      await Promise.allSettled(snapshot);
    }
  }
}
