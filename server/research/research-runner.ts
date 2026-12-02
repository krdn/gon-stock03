/**
 * 연구 라운드 워커 오케스트레이터(`server/research/research-runner.ts`).
 * - `.js`(빌드 산출물) 및 `.ts`(Node 24 / tsx 직접 실행) 양쪽 환경에서 워커 경로를 자동 해석한다.
 * - 워커 스레드 생성 시 `{ env: { NODE_ENV: process.env.NODE_ENV ?? 'production' } }`만 주입하여
 *   호스트 비밀값·브로커 자격증명·DB 핸들 노출을 원천 차단한다.
 * - 타임아웃 초과 시 `await worker.terminate()` 완료를 확인한 뒤 `TIMEOUT` 실패 및 lease 해제를 수행한다.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  loadResearchDatasetById,
  parseResearchDatasetId,
} from './datasets.ts';
import {
  DEFAULT_BASELINE_GENOME_ID,
  ResearchStore,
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

const DEFAULT_RUN_TIMEOUT_MS = 60_000;
const DEFAULT_LEASE_MS = 60_000;

/**
 * 현재 모듈 위치 기준으로 컴파일 산출물(`research-worker.js`) 우선,
 * 없으면 TypeScript 원본(`research-worker.ts`) URL을 반환한다.
 */
export function resolveWorkerScriptUrl(): URL {
  const jsUrl = new URL('./research-worker.js', import.meta.url);
  if (existsSync(fileURLToPath(jsUrl))) {
    return jsUrl;
  }
  const tsUrl = new URL('./research-worker.ts', import.meta.url);
  if (existsSync(fileURLToPath(tsUrl))) {
    return tsUrl;
  }
  throw new ResearchHttpError(
    500,
    'WORKER_SCRIPT_MISSING',
    'research-worker 실행 스크립트를 찾을 수 없습니다.',
  );
}

export interface ResearchRunnerOptions {
  store: ResearchStore;
  getWorkspaceDbPath: () => string;
  runTimeoutMs?: number;
  leaseMs?: number;
  iterationDelayMs?: number;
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
  terminating: boolean;
  completionPromise: Promise<void>;
}

/**
 * 연구 라운드 수명주기 및 `worker_threads` 실행 관리자.
 */
export class ResearchRunner {
  private readonly store: ResearchStore;
  private readonly getWorkspaceDbPath: () => string;
  private readonly runTimeoutMs: number;
  private readonly leaseMs: number;
  private readonly iterationDelayMs: number;
  private readonly activeWorkers = new Map<string, ActiveWorkerHandle>();
  private disposed = false;

  constructor(options: ResearchRunnerOptions) {
    this.store = options.store;
    this.getWorkspaceDbPath = options.getWorkspaceDbPath;
    this.runTimeoutMs = Math.max(50, Math.floor(options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS));
    this.leaseMs = Math.max(1_000, Math.floor(options.leaseMs ?? DEFAULT_LEASE_MS));
    this.iterationDelayMs = Math.max(0, Math.floor(options.iterationDelayMs ?? 0));

    // 부팅 시 만료/잔존 running run 복구 재확인
    this.store.recoverInterruptedRunsOnBoot();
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

  resumeRun(runId: string, expectedRevision?: number): ResearchRunRecord {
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
    clearTimeout(active.timeoutId);
    this.activeWorkers.delete(runId);

    try {
      active.worker.postMessage({
        type: 'CONTROL_STOP',
        reason,
      } satisfies MainToWorkerMessage);
    } catch {
      // 이미 종료된 포트 무시
    }

    try {
      await active.worker.terminate();
    } catch {
      // 이미 종료됨
    }
  }

  private spawnWorkerForRun(runId: string): void {
    const leased = this.store.acquireRunLease(runId, this.leaseMs);
    if (!leased) return;

    const rootParentId = leased.parentGenomeId ?? DEFAULT_BASELINE_GENOME_ID;
    const rootParentRec = this.store.getGenomeOrThrow(rootParentId);
    const currentChampRec =
      this.store.getGenome(leased.progress.championGenomeId) ?? rootParentRec;

    const lineageId =
      typeof leased.config.lineageId === 'string' && leased.config.lineageId.length > 0
        ? leased.config.lineageId
        : rootParentRec.lineageId;

    const loadedDataset =
      leased.datasetId === 'observed-daily-local'
        ? loadResearchDatasetById('observed-daily-local', this.getWorkspaceDbPath())
        : null;

    const initData: WorkerInitData = {
      runId: leased.id,
      fencingToken: leased.fencingToken,
      datasetId: leased.datasetId,
      datasetKind: loadedDataset?.summary.datasetKind ?? leased.datasetKind,
      observedUniverse: loadedDataset?.universe ?? null,
      observedTradingDays: loadedDataset?.summary.tradingDays ?? 0,
      seed: leased.seed,
      mode: leased.mode,
      budgetPreset: leased.budgetPreset,
      lineageId,
      rootParentGenome: rootParentRec.genome,
      resumeFromIteration: leased.progress.completedIterations,
      currentChampionGenome: currentChampRec.genome,
      currentChampionDetScore: currentChampRec.latestMetrics?.deterministicScore ?? null,
      iterationDelayMs: this.iterationDelayMs,
    };

    const workerUrl = resolveWorkerScriptUrl();
    const worker = new Worker(workerUrl, {
      env: { NODE_ENV: process.env.NODE_ENV ?? 'production' },
      execArgv: ['--no-warnings'],
      workerData: initData,
    });

    let settleCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      settleCompletion = resolve;
    });

    const timeoutId = setTimeout(() => {
      const handle = this.activeWorkers.get(runId);
      if (!handle || handle.fencingToken !== leased.fencingToken || handle.terminating) {
        return;
      }
      handle.terminating = true;
      this.activeWorkers.delete(runId);
      void (async () => {
        try {
          await handle.worker.terminate();
        } catch {
          // 워커 강제 종료 예외 무시
        }
        this.store.failRun({
          runId: leased.id,
          fencingToken: leased.fencingToken,
          errorCode: 'TIMEOUT',
          message: `연구 워커 제한 시간(${this.runTimeoutMs}ms)을 초과하여 안전 종료했습니다.`,
        });
        settleCompletion();
      })();
    }, this.runTimeoutMs);
    timeoutId.unref?.();

    const handle: ActiveWorkerHandle = {
      runId: leased.id,
      fencingToken: leased.fencingToken,
      worker,
      timeoutId,
      terminating: false,
      completionPromise,
    };
    this.activeWorkers.set(leased.id, handle);

    worker.on('message', (msg: WorkerToMainMessage) => {
      if (handle.terminating || this.disposed) return;

      try {
        if (msg.type === 'REGISTER_TRIAL') {
          const reg = this.store.registerTrialBeforeEval({
            runId: leased.id,
            fencingToken: leased.fencingToken,
            iteration: msg.iteration,
            lineageId,
            genomeId: msg.genomeId,
            parentGenomeId: msg.parentGenomeId,
            family: msg.family,
            unconstrained: msg.unconstrained,
            leaseMs: this.leaseMs,
          });
          worker.postMessage({
            type: 'TRIAL_REGISTERED',
            requestId: msg.requestId,
            allowed: reg.allowed,
            trialId: reg.trialId,
            cumulativeTrials: reg.cumulativeTrials,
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
            acceptedAsChampion: msg.acceptedAsChampion,
            championGenomeId: msg.championGenomeId,
            championScore: msg.championScore,
            championDeterministicHash: msg.championDeterministicHash,
          });
          worker.postMessage({
            type: 'ITERATION_ACK',
            requestId: msg.requestId,
            continueRun: saved,
          } satisfies MainToWorkerMessage);
          return;
        }

        if (msg.type === 'RUN_INSUFFICIENT_DATA') {
          handle.terminating = true;
          clearTimeout(handle.timeoutId);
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
          worker.unref();
          settleCompletion();
          return;
        }

        if (msg.type === 'RUN_FINISHED') {
          handle.terminating = true;
          clearTimeout(handle.timeoutId);
          this.activeWorkers.delete(leased.id);
          const actualNCum = Math.max(msg.summary.nBudget, this.store.countCumulativeTrials());
          this.store.completeRun({
            runId: leased.id,
            fencingToken: leased.fencingToken,
            datasetSha: msg.datasetSha,
            summary: { ...msg.summary, nCumulative: actualNCum },
          });
          worker.unref();
          settleCompletion();
          return;
        }

        if (msg.type === 'RUN_STOPPED') {
          handle.terminating = true;
          clearTimeout(handle.timeoutId);
          this.activeWorkers.delete(leased.id);
          worker.unref();
          settleCompletion();
          return;
        }

        if (msg.type === 'WORKER_ERROR') {
          handle.terminating = true;
          clearTimeout(handle.timeoutId);
          this.activeWorkers.delete(leased.id);
          this.store.failRun({
            runId: leased.id,
            fencingToken: leased.fencingToken,
            errorCode: msg.errorCode || 'WORKER_EXECUTION_ERROR',
            message: msg.message,
          });
          worker.unref();
          settleCompletion();
        }
      } catch (err) {
        clearTimeout(handle.timeoutId);
        this.activeWorkers.delete(leased.id);
        this.store.failRun({
          runId: leased.id,
          fencingToken: leased.fencingToken,
          errorCode: 'RUNNER_PERSIST_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
        void worker.terminate().catch(() => {});
        settleCompletion();
      }
    });

    worker.on('error', (err) => {
      if (handle.terminating || this.disposed) return;
      clearTimeout(handle.timeoutId);
      this.activeWorkers.delete(leased.id);
      this.store.failRun({
        runId: leased.id,
        fencingToken: leased.fencingToken,
        errorCode: 'WORKER_THREAD_CRASH',
        message: err instanceof Error ? err.message : String(err),
      });
      settleCompletion();
    });

    worker.on('exit', (code) => {
      clearTimeout(handle.timeoutId);
      if (this.activeWorkers.get(leased.id)?.fencingToken === leased.fencingToken) {
        this.activeWorkers.delete(leased.id);
        if (!handle.terminating && code !== 0) {
          this.store.failRun({
            runId: leased.id,
            fencingToken: leased.fencingToken,
            errorCode: 'WORKER_ABNORMAL_EXIT',
            message: `워커 스레드가 비정상 종료되었습니다(exitCode=${code}).`,
          });
        }
      }
      settleCompletion();
    });
  }

  /**
   * 실행 중인 모든 워커 스레드를 안전 종료한다.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const handles = [...this.activeWorkers.values()];
    this.activeWorkers.clear();

    await Promise.allSettled(
      handles.map(async (h) => {
        h.terminating = true;
        clearTimeout(h.timeoutId);
        await h.worker.terminate();
      }),
    );
  }
}
