/**
 * 연구 API CPU 연산용 경량 격리 워커 풀(`server/research/compute-pool.ts`).
 * - 동시 실행 상한(`maxConcurrentWorkers`, 기본 2)과 FIFO 대기 큐로 호스트 CPU·메모리 폭주를 방지한다.
 * - 모든 워커에 `buildIsolatedWorkerOptions`(환경변수 비상속 + V8 힙 상한 512MB/64MB)와
 *   실행 타임아웃 + `worker.terminate()` 정리를 강제한다.
 * - 워커 내부에서 SQLite에 절대 접근하지 않으며, 결과 저장은 호출측(메인 스레드) 전담이다.
 */
import { randomUUID } from 'node:crypto';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import type {
  ComputeAblationResult,
  ComputeAblationTask,
  ComputeArenaSimulateResult,
  ComputeArenaSimulateTask,
  ComputePromotionEvalResult,
  ComputePromotionEvalTask,
  ComputeTaskKind,
  ComputeWorkerResponse,
  ComputeWorkerResult,
  ComputeWorkerTask,
} from './compute-worker.ts';
import {
  buildIsolatedWorkerOptions,
  resolveResearchWorkerScriptUrl,
} from './research-runner.ts';
import { ResearchHttpError } from './types.ts';

export const DEFAULT_MAX_CONCURRENT_COMPUTE_WORKERS = 2;
export const DEFAULT_COMPUTE_TIMEOUT_MS = 30_000;

export interface ResearchComputePoolOptions {
  nodeEnv?: string;
  maxConcurrentWorkers?: number;
  computeTimeoutMs?: number;
  resolveComputeWorkerUrl?: () => URL;
  onWorkerSpawned?: (info: {
    taskId: string;
    kind: ComputeTaskKind;
    options: WorkerOptions;
  }) => void;
}

interface QueuedComputeJob {
  taskId: string;
  task: ComputeWorkerTask;
  resolve: (result: ComputeWorkerResult) => void;
  reject: (err: Error) => void;
}

interface ActiveComputeHandle {
  taskId: string;
  worker: Worker;
  timeoutId: ReturnType<typeof setTimeout>;
  settled: boolean;
  reject: (err: Error) => void;
}

/**
 * `ablation`, `promotion_eval`, `arena_simulate` 연산을 격리 `worker_threads`로 오프로딩하는 경량 풀.
 */
export class ResearchComputePool {
  private readonly nodeEnv: string;
  private readonly maxConcurrentWorkers: number;
  private readonly computeTimeoutMs: number;
  private readonly resolveWorkerUrl: () => URL;
  private readonly onWorkerSpawned?: (info: {
    taskId: string;
    kind: ComputeTaskKind;
    options: WorkerOptions;
  }) => void;
  private readonly queue: QueuedComputeJob[] = [];
  private readonly activeHandles = new Set<ActiveComputeHandle>();
  private readonly trackedWorkers = new Set<Worker>();
  private readonly terminatingPromises = new Set<Promise<void>>();
  private disposed = false;

  constructor(options: ResearchComputePoolOptions = {}) {
    this.nodeEnv =
      options.nodeEnv && options.nodeEnv.trim().length > 0
        ? options.nodeEnv.trim()
        : 'production';
    this.maxConcurrentWorkers = Math.max(
      1,
      Math.floor(options.maxConcurrentWorkers ?? DEFAULT_MAX_CONCURRENT_COMPUTE_WORKERS),
    );
    this.computeTimeoutMs = Math.max(
      25,
      Math.floor(options.computeTimeoutMs ?? DEFAULT_COMPUTE_TIMEOUT_MS),
    );
    this.resolveWorkerUrl =
      options.resolveComputeWorkerUrl ?? (() => resolveResearchWorkerScriptUrl('compute-worker'));
    this.onWorkerSpawned = options.onWorkerSpawned;
  }

  getActiveCount(): number {
    return this.activeHandles.size;
  }

  getQueuedCount(): number {
    return this.queue.length;
  }

  getMaxConcurrentWorkers(): number {
    return this.maxConcurrentWorkers;
  }

  runAblation(task: Omit<ComputeAblationTask, 'kind'>): Promise<ComputeAblationResult> {
    return this.runTask({ kind: 'ablation', ...task }) as Promise<ComputeAblationResult>;
  }

  runPromotionEval(
    task: Omit<ComputePromotionEvalTask, 'kind'>,
  ): Promise<ComputePromotionEvalResult> {
    return this.runTask({ kind: 'promotion_eval', ...task }) as Promise<ComputePromotionEvalResult>;
  }

  runArenaSimulate(
    task: Omit<ComputeArenaSimulateTask, 'kind'>,
  ): Promise<ComputeArenaSimulateResult> {
    return this.runTask({ kind: 'arena_simulate', ...task }) as Promise<ComputeArenaSimulateResult>;
  }

  runTask(task: ComputeWorkerTask): Promise<ComputeWorkerResult> {
    if (this.disposed) {
      return Promise.reject(
        new ResearchHttpError(503, 'SERVICE_DISPOSED', '연구 계산 워커 풀이 종료 중입니다.'),
      );
    }

    const taskId = `cmp-${randomUUID()}`;
    return new Promise<ComputeWorkerResult>((resolve, reject) => {
      this.queue.push({ taskId, task, resolve, reject });
      this.pumpQueue();
    });
  }

  private trackTerminationPromise(promise: Promise<void>): Promise<void> {
    const tracked = promise
      .catch(() => {
        // 종료 경합 예외 무시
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
          // 이미 종료된 워커 무시
        } finally {
          this.trackedWorkers.delete(worker);
        }
      })(),
    );
  }

  private pumpQueue(): void {
    if (this.disposed) return;
    while (this.activeHandles.size < this.maxConcurrentWorkers && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      this.launchJob(next);
    }
  }

  private launchJob(job: QueuedComputeJob): void {
    let workerUrl: URL;
    let workerOptions: WorkerOptions;
    let worker: Worker;

    try {
      workerUrl = this.resolveWorkerUrl();
      workerOptions = buildIsolatedWorkerOptions(this.nodeEnv, job.task);
      worker = new Worker(workerUrl, workerOptions);
      this.onWorkerSpawned?.({
        taskId: job.taskId,
        kind: job.task.kind,
        options: workerOptions,
      });
    } catch (err) {
      const wrapped =
        err instanceof ResearchHttpError
          ? err
          : new ResearchHttpError(
              500,
              'COMPUTE_WORKER_SPAWN_FAILED',
              `계산 워커 기동 실패: ${err instanceof Error ? err.message : String(err)}`,
            );
      job.reject(wrapped);
      return;
    }

    this.trackedWorkers.add(worker);

    const handle: ActiveComputeHandle = {
      taskId: job.taskId,
      worker,
      timeoutId: setTimeout(() => {
        settle(
          null,
          new ResearchHttpError(
            504,
            'COMPUTE_WORKER_TIMEOUT',
            `연구 계산 워커 제한 시간(${this.computeTimeoutMs}ms)을 초과하여 안전 종료했습니다.`,
          ),
          true,
        );
      }, this.computeTimeoutMs),
      settled: false,
      reject: job.reject,
    };
    handle.timeoutId.unref?.();
    this.activeHandles.add(handle);

    const settle = (
      result: ComputeWorkerResult | null,
      err: Error | null,
      forceTerminate: boolean,
    ): void => {
      if (handle.settled) return;
      handle.settled = true;
      clearTimeout(handle.timeoutId);
      this.activeHandles.delete(handle);

      if (forceTerminate) {
        void this.terminateWorkerTracked(worker);
      } else {
        worker.unref();
      }

      if (err) {
        job.reject(err);
      } else if (result) {
        job.resolve(result);
      } else {
        job.reject(
          new ResearchHttpError(
            500,
            'COMPUTE_WORKER_EMPTY_RESULT',
            '연구 계산 워커가 빈 응답을 반환했습니다.',
          ),
        );
      }

      this.pumpQueue();
    };

    worker.on('message', (msg: ComputeWorkerResponse) => {
      if (!msg || typeof msg !== 'object') {
        settle(
          null,
          new ResearchHttpError(
            500,
            'COMPUTE_WORKER_INVALID_MESSAGE',
            '연구 계산 워커 응답 형식이 유효하지 않습니다.',
          ),
          true,
        );
        return;
      }
      if (msg.ok) {
        settle(msg.result, null, false);
        return;
      }
      settle(
        null,
        new ResearchHttpError(
          500,
          msg.errorCode || 'COMPUTE_WORKER_EXECUTION_ERROR',
          msg.message || '연구 계산 워커 실행 중 오류가 발생했습니다.',
        ),
        false,
      );
    });

    worker.on('error', (err: Error & { code?: string }) => {
      const isOom = err?.code === 'ERR_WORKER_OUT_OF_MEMORY';
      settle(
        null,
        new ResearchHttpError(
          500,
          isOom ? 'COMPUTE_WORKER_OOM' : 'COMPUTE_WORKER_ERROR',
          err instanceof Error ? err.message : String(err),
        ),
        true,
      );
    });

    worker.on('exit', (code) => {
      this.trackedWorkers.delete(worker);
      if (!handle.settled) {
        settle(
          null,
          new ResearchHttpError(
            500,
            'COMPUTE_WORKER_ABNORMAL_EXIT',
            `연구 계산 워커가 결과 반환 없이 비정상 종료되었습니다(exitCode=${code}).`,
          ),
          false,
        );
      }
    });
  }

  /**
   * 대기 큐를 거절하고 실행 중·잔여 워커 스레드 종료를 전수 `await`한다.
   */
  async dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      const disposeErr = new ResearchHttpError(
        503,
        'SERVICE_DISPOSED',
        '연구 계산 워커 풀이 종료되었습니다.',
      );

      while (this.queue.length > 0) {
        const queued = this.queue.shift();
        queued?.reject(disposeErr);
      }

      const active = [...this.activeHandles];
      this.activeHandles.clear();
      for (const handle of active) {
        if (!handle.settled) {
          handle.settled = true;
          clearTimeout(handle.timeoutId);
          handle.reject(disposeErr);
        }
        void this.terminateWorkerTracked(handle.worker);
      }

      for (const worker of [...this.trackedWorkers]) {
        void this.terminateWorkerTracked(worker);
      }
    }

    while (this.terminatingPromises.size > 0) {
      const snapshot = [...this.terminatingPromises];
      await Promise.allSettled(snapshot);
    }
  }
}
