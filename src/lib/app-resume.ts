import type { RefreshStateOutcome, RefreshTrackerState } from '../pages/orders-helpers.ts';

/** `App.tsx`의 상태 조회 단조 시퀀스 카운터. */
export interface AppRequestSequenceState {
  issued: number;
  applied: number;
}

/** 가변 ref 인터페이스(`React.MutableRefObject` 호환). */
export interface MutableRefLike<T> {
  current: T;
}

/** 탭 복귀·숨김 경합 제어기 의존성. */
export interface AppResumeControllerDeps {
  requests: AppRequestSequenceState;
  tracker: RefreshTrackerState;
  resumeInFlightSeqRef: MutableRefLike<number | null>;
  resumeAbortRef: MutableRefLike<AbortController | null>;
  invalidateResume: () => void;
  refreshState: (externalSignal?: AbortSignal) => Promise<RefreshStateOutcome>;
  startPolling: () => void;
  stopPolling: () => void;
}

/** 탭 가시성 전환 및 BFCache 복원 시 재관측 경합을 제어하는 핸들러 묶음. */
export interface AppResumeController {
  /** 탭 복귀(`visible` 또는 `pageshow.persisted`) 시 재관측을 시작한다. */
  resume: () => void;
  /** 탭 숨김(`hidden`) 시 폴링을 멈추고 진행 중 복귀 요청을 취소·무효화한다. */
  onHide: () => void;
  /** 이펙트 정리(언마운트) 시 폴링과 진행 중 복귀 요청을 정리한다. */
  dispose: () => void;
}

/**
 * 빠른 `visible → hidden → visible` 탭 전환 중에도 응답 역전이나 재관측 건너뛰기가 발생하지 않도록
 * 복귀 재관측 수명주기를 관리한다.
 * - 동일 복귀 시점의 `visibilitychange(visible)` + `pageshow(persisted)` 중복은 `resumeInFlightSeqRef`로 1회만 발행한다.
 * - `hidden` 전환 시 진행 중이던 복귀 요청의 단조 시퀀스를 즉시 무효화하고 `AbortController`로 취소하며
 *   `resumeInFlightSeqRef`를 해제해 직후 `visible` 복귀가 재관측을 건너뛰지 않도록 보장한다.
 * - 완료·예외·취소 모든 경로의 `finally`에서 현재 `seq` 일치 시에만 `resumeInFlightSeqRef`를 조건부 해제한다.
 */
export function createAppResumeController(deps: AppResumeControllerDeps): AppResumeController {
  const cancelPendingResume = () => {
    const pendingController = deps.resumeAbortRef.current;
    const pendingSeq = deps.resumeInFlightSeqRef.current;
    deps.resumeAbortRef.current = null;
    deps.resumeInFlightSeqRef.current = null;
    if (pendingSeq !== null && pendingSeq >= deps.requests.applied) {
      const cancelSeq = ++deps.requests.issued;
      deps.requests.applied = cancelSeq;
      deps.tracker.appliedSeq = cancelSeq;
      deps.tracker.appliedOutcome = 'failed';
    }
    if (pendingController && !pendingController.signal.aborted) {
      pendingController.abort();
    }
  };

  const releaseIfCurrent = (seq: number, controller: AbortController) => {
    if (deps.resumeInFlightSeqRef.current === seq) {
      deps.resumeInFlightSeqRef.current = null;
    }
    if (deps.resumeAbortRef.current === controller) {
      deps.resumeAbortRef.current = null;
    }
  };

  const resume = () => {
    const pendingResumeSeq = deps.resumeInFlightSeqRef.current;
    if (pendingResumeSeq !== null && deps.tracker.inFlight.has(pendingResumeSeq)) {
      deps.startPolling();
      return;
    }
    const staleController = deps.resumeAbortRef.current;
    deps.resumeAbortRef.current = null;
    deps.resumeInFlightSeqRef.current = null;
    if (staleController && !staleController.signal.aborted) {
      staleController.abort();
    }

    const resumeSeq = ++deps.requests.issued;
    deps.requests.applied = resumeSeq;
    deps.tracker.appliedSeq = resumeSeq;
    deps.tracker.appliedOutcome = 'failed';
    deps.invalidateResume();

    const controller = new AbortController();
    const nextSeq = deps.requests.issued + 1;
    deps.resumeInFlightSeqRef.current = nextSeq;
    deps.resumeAbortRef.current = controller;
    let started: Promise<RefreshStateOutcome> | null = null;
    try {
      started = deps.refreshState(controller.signal);
    } finally {
      if (started === null) {
        releaseIfCurrent(nextSeq, controller);
      }
    }
    void started.then(
      () => releaseIfCurrent(nextSeq, controller),
      () => releaseIfCurrent(nextSeq, controller),
    );
    deps.startPolling();
  };

  const onHide = () => {
    deps.stopPolling();
    cancelPendingResume();
  };

  const dispose = () => {
    deps.stopPolling();
    cancelPendingResume();
  };

  return { resume, onHide, dispose };
}
