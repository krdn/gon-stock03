/**
 * 연구 API CPU 연산용 경량 격리 워커 풀(`server/research/compute-pool.ts`).
 * - DB 비의존 `worker-options.ts`만 import해 전이 의존성 그래프에 `node:sqlite`·`datasets`·`research-store`가
 *   절대 포함되지 않음을 보장한다.
 * - 선행 용량 예약(`tryAcquirePermit` / `submitWithPermit`)으로 포화 시 무거운 데이터셋·슬라이스 준비 전에
 *   즉시 `503 QUEUE_FULL`로 거절하며, 준비 단계 예외 시 permit 누수 0건을 보장한다.
 * - `new Worker(...)` 직후 `trackedWorkers`·`activeHandles`·이벤트 핸들러를 최우선 등록해
 *   `onWorkerSpawned` 예외 시에도 워커를 즉시 `terminate()` 정리(untracked 고아 0건)한다.
 * - one-shot 워커가 결과/오류를 전송하거나 타임아웃되어도 `worker.terminate()` 완료 전까지는
 *   슬롯을 해제하지 않으며, 스레드 종료 확인 후에만 `trackedWorkers` 제거 및 다음 대기 작업 시작을 수행한다.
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
import { ResearchHttpError } from './types.ts';
import {
  buildIsolatedWorkerOptions,
  resolveResearchWorkerScriptUrl,
} from './worker-options.ts';

export const DEFAULT_MAX_CONCURRENT_COMPUTE_WORKERS = 2;
export const DEFAULT_MAX_COMPUTE_QUEUE_SIZE = 16;
export const DEFAULT_COMPUTE_TIMEOUT_MS = 30_000;
export const DEFAULT_COMPUTE_RETRY_AFTER_SEC = 5;

/**
 * 계산 워커 풀 대기 큐가 포화 상태일 때 admission 시점에 즉시 발생시키는 503 과부하 오류.
 */
export class ComputePoolOverloadedError extends ResearchHttpError {
  readonly retryAfterSec: number;

  constructor(
    message = '연구 계산 워커 풀 대기 큐가 포화 상태입니다. 잠시 후 다시 시도하세요.',
    retryAfterSec = DEFAULT_COMPUTE_RETRY_AFTER_SEC,
  ) {
    super(503, 'QUEUE_FULL', message, { retryAfterSec });
    this.name = 'ComputePoolOverloadedError';
    this.retryAfterSec = retryAfterSec;
  }
}

export interface ComputePoolPermit {
  readonly id: string;
  release(): void;
}

export type ComputePermitAcquireResult =
  | { acquired: true; permit: ComputePoolPermit }
  | { acquired: false; error: ComputePoolOverloadedError };

export interface ResearchComputePoolOptions {
  nodeEnv?: string;
  maxConcurrentWorkers?: number;
  maxQueueSize?: number;
  computeTimeoutMs?: number;
  queueTimeoutMs?: number;
  resolveComputeWorkerUrl?: () => URL;
  onWorkerSpawned?: (info: {
    taskId: string;
    kind: ComputeTaskKind;
    options: WorkerOptions;
  }) => void;
}

export type ComputeSubmissionResult<T extends ComputeWorkerResult = ComputeWorkerResult> =
  | { accepted: true; taskId: string; promise: Promise<T> }
  | { accepted: false; error: ComputePoolOverloadedError };

interface QueuedComputeJob {
  taskId: string;
  task: ComputeWorkerTask;
  resolve: (result: ComputeWorkerResult) => void;
  reject: (err: Error) => void;
  queueTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveComputeHandle {
  taskId: string;
  worker: Worker;
  timeoutId: ReturnType<typeof setTimeout>;
  resultSettled: boolean;
  slotReleased: boolean;
  terminating: boolean;
  resolve: (result: ComputeWorkerResult) => void;
  reject: (err: Error) => void;
}

/**
 * `ablation`, `promotion_eval`, `arena_simulate` 연산을 격리 `worker_threads`로 오프로딩하는 경량 풀.
 */
export class ResearchComputePool {
  private readonly nodeEnv: string;
  private readonly maxConcurrentWorkers: number;
  private readonly maxQueueSize: number;
  private readonly computeTimeoutMs: number;
  private readonly queueTimeoutMs: number;
  private readonly resolveWorkerUrl: () => URL;
  private readonly onWorkerSpawned?: (info: {
    taskId: string;
    kind: ComputeTaskKind;
    options: WorkerOptions;
  }) => void;
  private readonly queue: QueuedComputeJob[] = [];
  private readonly activeHandles = new Set<ActiveComputeHandle>();
  private readonly trackedWorkers = new Set<Worker>();
  private readonly reservedPermits = new Set<string>();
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
    this.maxQueueSize = Math.max(
      0,
      Math.floor(options.maxQueueSize ?? DEFAULT_MAX_COMPUTE_QUEUE_SIZE),
    );
    this.computeTimeoutMs = Math.max(
      25,
      Math.floor(options.computeTimeoutMs ?? DEFAULT_COMPUTE_TIMEOUT_MS),
    );
    this.queueTimeoutMs = Math.max(
      25,
      Math.floor(options.queueTimeoutMs ?? this.computeTimeoutMs),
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

  getTrackedWorkerCount(): number {
    return this.trackedWorkers.size;
  }

  getReservedPermitCount(): number {
    return this.reservedPermits.size;
  }

  getMaxConcurrentWorkers(): number {
    return this.maxConcurrentWorkers;
  }

  getMaxQueueSize(): number {
    return this.maxQueueSize;
  }

  getTotalCapacity(): number {
    return this.maxConcurrentWorkers + this.maxQueueSize;
  }

  /**
   * 무거운 입력 스냅샷/데이터셋 슬라이스를 준비하기 전에 풀 수용 용량을 선행 예약한다.
   * - 포화 시 즉시 `acquired: false`(`503 QUEUE_FULL`)를 반환한다.
   * - 확보된 permit은 반드시 `submitWithPermit(...)`에 소비하거나 `finally`에서 `permit.release()`로 반납해야 한다.
   */
  tryAcquirePermit(): ComputePermitAcquireResult {
    if (this.disposed) {
      return {
        acquired: false,
        error: new ComputePoolOverloadedError('연구 계산 워커 풀이 종료 중입니다.', 1),
      };
    }

    const inUse = this.activeHandles.size + this.queue.length + this.reservedPermits.size;
    if (inUse >= this.getTotalCapacity()) {
      return {
        acquired: false,
        error: new ComputePoolOverloadedError(
          `연구 계산 워커 풀 수용 상한(${this.getTotalCapacity()}건)에 도달했습니다. 잠시 후 다시 시도하세요.`,
        ),
      };
    }

    const id = `perm-${randomUUID()}`;
    this.reservedPermits.add(id);
    const permit: ComputePoolPermit = {
      id,
      release: () => {
        this.reservedPermits.delete(id);
      },
    };
    return { acquired: true, permit };
  }

  /**
   * 선행 확보한 permit을 소비해 태스크를 즉시 실행 또는 큐잉한다.
   */
  submitWithPermit(
    permit: ComputePoolPermit,
    task: ComputeWorkerTask,
  ): { taskId: string; promise: Promise<ComputeWorkerResult> } {
    const hadPermit = this.reservedPermits.delete(permit.id);
    if (!hadPermit) {
      throw new ResearchHttpError(
        500,
        'INVALID_COMPUTE_PERMIT',
        '유효하지 않거나 이미 소비된 계산 워커 풀 permit입니다.',
      );
    }
    if (this.disposed) {
      return {
        taskId: `cmp-${randomUUID()}`,
        promise: Promise.reject(
          new ResearchHttpError(503, 'SERVICE_DISPOSED', '연구 계산 워커 풀이 종료 중입니다.'),
        ),
      };
    }

    const taskId = `cmp-${randomUUID()}`;
    let resolveFn!: (result: ComputeWorkerResult) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<ComputeWorkerResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const job: QueuedComputeJob = {
      taskId,
      task,
      resolve: resolveFn,
      reject: rejectFn,
      queueTimer: null,
    };

    const willExecuteImmediately =
      this.activeHandles.size < this.maxConcurrentWorkers && this.queue.length === 0;
    if (willExecuteImmediately) {
      this.launchJob(job);
    } else {
      job.queueTimer = setTimeout(() => {
        const idx = this.queue.indexOf(job);
        if (idx === -1) return;
        this.queue.splice(idx, 1);
        job.queueTimer = null;
        job.reject(
          new ResearchHttpError(
            503,
            'COMPUTE_QUEUE_TIMEOUT',
            `연구 계산 대기 시간 상한(${this.queueTimeoutMs}ms)을 초과했습니다.`,
            { retryAfterSec: DEFAULT_COMPUTE_RETRY_AFTER_SEC },
          ),
        );
      }, this.queueTimeoutMs);
      job.queueTimer.unref?.();
      this.queue.push(job);
    }

    return { taskId, promise };
  }

  submitAblationWithPermit(
    permit: ComputePoolPermit,
    task: Omit<ComputeAblationTask, 'kind'>,
  ): { taskId: string; promise: Promise<ComputeAblationResult> } {
    return this.submitWithPermit(permit, { kind: 'ablation', ...task }) as {
      taskId: string;
      promise: Promise<ComputeAblationResult>;
    };
  }

  submitPromotionEvalWithPermit(
    permit: ComputePoolPermit,
    task: Omit<ComputePromotionEvalTask, 'kind'>,
  ): { taskId: string; promise: Promise<ComputePromotionEvalResult> } {
    return this.submitWithPermit(permit, { kind: 'promotion_eval', ...task }) as {
      taskId: string;
      promise: Promise<ComputePromotionEvalResult>;
    };
  }

  submitArenaSimulateWithPermit(
    permit: ComputePoolPermit,
    task: Omit<ComputeArenaSimulateTask, 'kind'>,
  ): { taskId: string; promise: Promise<ComputeArenaSimulateResult> } {
    return this.submitWithPermit(permit, { kind: 'arena_simulate', ...task }) as {
      taskId: string;
      promise: Promise<ComputeArenaSimulateResult>;
    };
  }

  /**
   * 동기 admission 판정 후 수락된 태스크만 큐/슬롯에 적재한다.
   * 포화 시 입력 스냅샷(`universe` 등)을 큐에 저장하지 않고 즉시 `accepted: false`를 반환한다.
   */
  trySubmitAblation(
    task: Omit<ComputeAblationTask, 'kind'>,
  ): ComputeSubmissionResult<ComputeAblationResult> {
    return this.trySubmitTask({ kind: 'ablation', ...task }) as ComputeSubmissionResult<ComputeAblationResult>;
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

  trySubmitTask(task: ComputeWorkerTask): ComputeSubmissionResult<ComputeWorkerResult> {
    const acquired = this.tryAcquirePermit();
    if (!acquired.acquired) {
      return { accepted: false, error: acquired.error };
    }
    const { taskId, promise } = this.submitWithPermit(acquired.permit, task);
    return { accepted: true, taskId, promise };
  }

  runTask(task: ComputeWorkerTask): Promise<ComputeWorkerResult> {
    if (this.disposed) {
      return Promise.reject(
        new ResearchHttpError(503, 'SERVICE_DISPOSED', '연구 계산 워커 풀이 종료 중입니다.'),
      );
    }
    const submitted = this.trySubmitTask(task);
    if (!submitted.accepted) {
      return Promise.reject(submitted.error);
    }
    return submitted.promise;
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
          // 이미 종료되었거나 종료 경합 중인 워커 예외 무시 (풀 deadlock 방지)
        } finally {
          this.trackedWorkers.delete(worker);
        }
      })(),
    );
  }

  private drainQueue(): void {
    if (this.disposed) return;
    while (this.activeHandles.size < this.maxConcurrentWorkers && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      if (next.queueTimer !== null) {
        clearTimeout(next.queueTimer);
        next.queueTimer = null;
      }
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
    } catch (err) {
      const wrapped =
        err instanceof ResearchHttpError
          ? err
          : new ResearchHttpError(
              500,
              'SPAWN_FAILED',
              `계산 워커 기동 실패: ${err instanceof Error ? err.message : String(err)}`,
            );
      job.reject(wrapped);
      return;
    }

    // new Worker 직후 최우선으로 trackedWorkers·activeHandles·이벤트 핸들러 소유권을 등록한다
    // (onWorkerSpawned 예외 시에도 untracked 고아 워커 누수 0건 보장)
    this.trackedWorkers.add(worker);

    const handle: ActiveComputeHandle = {
      taskId: job.taskId,
      worker,
      timeoutId: setTimeout(() => {
        finishAndTerminate(
          null,
          new ResearchHttpError(
            504,
            'COMPUTE_WORKER_TIMEOUT',
            `연구 계산 워커 제한 시간(${this.computeTimeoutMs}ms)을 초과하여 안전 종료했습니다.`,
          ),
        );
      }, this.computeTimeoutMs),
      resultSettled: false,
      slotReleased: false,
      terminating: false,
      resolve: job.resolve,
      reject: job.reject,
    };
    handle.timeoutId.unref?.();
    this.activeHandles.add(handle);

    const releaseSlotOnce = (): void => {
      if (handle.slotReleased) return;
      handle.slotReleased = true;
      clearTimeout(handle.timeoutId);
      this.trackedWorkers.delete(worker);
      this.activeHandles.delete(handle);
      this.drainQueue();
    };

    /**
     * 결과/오류/타임아웃/스폰 훅 예외 확정 후 워커 스레드 종료(`worker.terminate()` 완료)까지
     * 슬롯을 점유한 뒤, 종료 완료 시점에 슬롯 해제 + 다음 대기 작업 시작 + 호출자 Promise 완료를 수행한다.
     */
    const finishAndTerminate = (
      result: ComputeWorkerResult | null,
      err: Error | null,
    ): void => {
      if (handle.resultSettled) return;
      handle.resultSettled = true;
      clearTimeout(handle.timeoutId);

      const settleCaller = (): void => {
        if (err) {
          handle.reject(err);
        } else if (result) {
          handle.resolve(result);
        } else {
          handle.reject(
            new ResearchHttpError(
              500,
              'COMPUTE_WORKER_EMPTY_RESULT',
              '연구 계산 워커가 빈 응답을 반환했습니다.',
            ),
          );
        }
      };

      if (handle.slotReleased) {
        settleCaller();
        return;
      }

      handle.terminating = true;
      void this.terminateWorkerTracked(worker).finally(() => {
        releaseSlotOnce();
        settleCaller();
      });
    };

    worker.on('message', (msg: ComputeWorkerResponse) => {
      if (handle.resultSettled) return;
      if (!msg || typeof msg !== 'object') {
        finishAndTerminate(
          null,
          new ResearchHttpError(
            500,
            'COMPUTE_WORKER_INVALID_MESSAGE',
            '연구 계산 워커 응답 형식이 유효하지 않습니다.',
          ),
        );
        return;
      }
      if (msg.ok) {
        finishAndTerminate(msg.result, null);
        return;
      }
      finishAndTerminate(
        null,
        new ResearchHttpError(
          500,
          msg.errorCode || 'COMPUTE_WORKER_EXECUTION_ERROR',
          msg.message || '연구 계산 워커 실행 중 오류가 발생했습니다.',
        ),
      );
    });

    worker.on('error', (err: Error & { code?: string }) => {
      if (handle.resultSettled) return;
      const isOom = err?.code === 'ERR_WORKER_OUT_OF_MEMORY';
      finishAndTerminate(
        null,
        new ResearchHttpError(
          500,
          isOom ? 'COMPUTE_WORKER_OOM' : 'COMPUTE_WORKER_ERROR',
          err instanceof Error ? err.message : String(err),
        ),
      );
    });

    worker.on('exit', (code) => {
      this.trackedWorkers.delete(worker);
      if (!handle.resultSettled) {
        // 결과 수신 전 예기치 않은 종료(크래시/OOM 등): 실패로 확정하고 슬롯 즉시 해제
        handle.resultSettled = true;
        releaseSlotOnce();
        handle.reject(
          new ResearchHttpError(
            500,
            code !== 0 ? 'COMPUTE_WORKER_ABNORMAL_EXIT' : 'COMPUTE_WORKER_EMPTY_RESULT',
            code !== 0
              ? `연구 계산 워커가 결과 반환 없이 비정상 종료되었습니다(exitCode=${code}).`
              : '연구 계산 워커가 결과 반환 없이 종료되었습니다.',
          ),
        );
        return;
      }
      // 이미 결과 수신 후 의도적 terminate() 진행 중인 경우: terminate().finally()가 슬롯 해제 및 결과 반환을 처리한다.
      if (!handle.terminating) {
        releaseSlotOnce();
      }
    });

    // 소유권 및 핸들러 등록 완료 후에만 onWorkerSpawned 콜백 실행 (예외 시 즉시 terminate 후 SPAWN_FAILED 반환)
    if (this.onWorkerSpawned) {
      try {
        this.onWorkerSpawned({
          taskId: job.taskId,
          kind: job.task.kind,
          options: workerOptions,
        });
      } catch (callbackErr) {
        const wrapped =
          callbackErr instanceof ResearchHttpError
            ? callbackErr
            : new ResearchHttpError(
                500,
                'SPAWN_FAILED',
                `계산 워커 스폰 후처리 실패: ${callbackErr instanceof Error ? callbackErr.message : String(callbackErr)}`,
              );
        finishAndTerminate(null, wrapped);
      }
    }
  }

  /**
   * 대기 큐를 거절하고 실행 중·잔여 워커 스레드 종료를 전수 `await`한다.
   */
  async dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      this.reservedPermits.clear();
      const disposeErr = new ResearchHttpError(
        503,
        'SERVICE_DISPOSED',
        '연구 계산 워커 풀이 종료되었습니다.',
      );

      while (this.queue.length > 0) {
        const queued = this.queue.shift();
        if (queued) {
          if (queued.queueTimer !== null) {
            clearTimeout(queued.queueTimer);
            queued.queueTimer = null;
          }
          queued.reject(disposeErr);
        }
      }

      const active = [...this.activeHandles];
      for (const handle of active) {
        clearTimeout(handle.timeoutId);
        handle.terminating = true;
        const shouldReject = !handle.resultSettled;
        handle.resultSettled = true;
        void this.terminateWorkerTracked(handle.worker).finally(() => {
          handle.slotReleased = true;
          this.activeHandles.delete(handle);
          this.trackedWorkers.delete(handle.worker);
          if (shouldReject) {
            handle.reject(disposeErr);
          }
        });
      }

      for (const worker of [...this.trackedWorkers]) {
        void this.terminateWorkerTracked(worker);
      }
    }

    while (this.terminatingPromises.size > 0) {
      const snapshot = [...this.terminatingPromises];
      await Promise.allSettled(snapshot);
    }
    this.activeHandles.clear();
    this.trackedWorkers.clear();
    this.reservedPermits.clear();
  }
}
