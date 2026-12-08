import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNC_AFTER_ACTION_TIMEOUT_MS,
  runSyncStateAfterAction,
  type RefreshStateOutcome,
  type RefreshTrackerState,
  type SyncTimeoutHandle,
} from '../src/pages/orders-helpers.ts';
import { createAppResumeController } from '../src/lib/app-resume.ts';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function createFakeTimerHub() {
  let nextId = 1;
  const active = new Map<number, { cb: () => void; ms: number }>();
  return {
    active,
    scheduleTimeout: (cb: () => void, ms: number): SyncTimeoutHandle => {
      const id = nextId++;
      active.set(id, { cb, ms });
      return id;
    },
    cancelTimeout: (id: SyncTimeoutHandle): void => {
      active.delete(Number(id));
    },
    fireAll: () => {
      for (const [id, entry] of [...active.entries()]) {
        active.delete(id);
        entry.cb();
      }
    },
  };
}

test('runSyncStateAfterAction: 정상 ok/restarted는 즉시 반환하고 타이머 누수가 없다', async () => {
  for (const expected of ['ok', 'restarted'] as const) {
    const timers = createFakeTimerHub();
    let issued = 5;
    const tracker: RefreshTrackerState = { appliedSeq: 5, appliedOutcome: 'ok', inFlight: new Map() };
    let aborted = false;

    const outcome = await runSyncStateAfterAction({
      getIssuedSeq: () => issued,
      tracker,
      refreshState: async signal => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        issued += 1;
        tracker.appliedSeq = issued;
        tracker.appliedOutcome = expected;
        return expected;
      },
      scheduleTimeout: timers.scheduleTimeout,
      cancelTimeout: timers.cancelTimeout,
    });

    assert.equal(outcome, expected);
    assert.equal(aborted, false);
    assert.equal(timers.active.size, 0, '정상 종료 시 타이머가 반드시 정리되어야 함');
  }
});

test('runSyncStateAfterAction: 초기 재조회 무응답이 총량 상한(15초)을 초과하면 즉시 abort 후 failed 반환 및 타이머 정리', async () => {
  const timers = createFakeTimerHub();
  let issued = 10;
  const tracker: RefreshTrackerState = { appliedSeq: 10, appliedOutcome: 'ok', inFlight: new Map() };
  const initialDeferred = createDeferred<RefreshStateOutcome>();
  let observedSignal: AbortSignal | undefined;

  const pending = runSyncStateAfterAction({
    getIssuedSeq: () => issued,
    tracker,
    refreshState: signal => {
      observedSignal = signal;
      issued += 1;
      tracker.inFlight.set(issued, initialDeferred.promise);
      return initialDeferred.promise;
    },
    scheduleTimeout: timers.scheduleTimeout,
    cancelTimeout: timers.cancelTimeout,
  });

  assert.equal(timers.active.size, 1);
  const [[, scheduled]] = [...timers.active.entries()];
  assert.equal(scheduled.ms, SYNC_AFTER_ACTION_TIMEOUT_MS);
  assert.equal(SYNC_AFTER_ACTION_TIMEOUT_MS, 15_000);
  assert.equal(observedSignal?.aborted, false);

  // 총량 상한 타이머 발화 -> 초기 요청 abort + 즉시 fail-closed 'failed' 반환
  timers.fireAll();
  const outcome = await pending;
  assert.equal(outcome, 'failed');
  assert.equal(observedSignal?.aborted, true);
  assert.equal(timers.active.size, 0);

  // 뒤늦은 초기 응답 해소 후에도 예외 없음
  initialDeferred.resolve('ok');
});

test('runSyncStateAfterAction: 추월 연쇄 대기 중 총량 상한 초과 시 후속 GET 3회 완료 전에도 즉시 failed로 해제된다', async () => {
  const timers = createFakeTimerHub();
  let issued = 0;
  const tracker: RefreshTrackerState = { appliedSeq: 0, appliedOutcome: null, inFlight: new Map() };

  const s1 = createDeferred<RefreshStateOutcome>();
  const s2 = createDeferred<RefreshStateOutcome>();
  const s3 = createDeferred<RefreshStateOutcome>();

  const pending = runSyncStateAfterAction({
    getIssuedSeq: () => issued,
    tracker,
    refreshState: () => {
      issued += 1; // seq=1
      tracker.inFlight.set(1, s1.promise);
      return s1.promise;
    },
    scheduleTimeout: timers.scheduleTimeout,
    cancelTimeout: timers.cancelTimeout,
  });

  // seq=2 추월 요청 진입 후 seq=1이 503 조기 실패
  issued = 2;
  tracker.inFlight.set(2, s2.promise);
  tracker.inFlight.delete(1);
  tracker.appliedSeq = 1;
  tracker.appliedOutcome = 'failed';
  s1.resolve('failed');

  // seq=2 대기 중 seq=3 연쇄 진입, seq=2 실패
  await Promise.resolve();
  issued = 3;
  tracker.inFlight.set(3, s3.promise);
  tracker.inFlight.delete(2);
  tracker.appliedSeq = 2;
  tracker.appliedOutcome = 'failed';
  s2.resolve('failed');

  await Promise.resolve();
  // seq=3이 계속 무응답인 상태에서 총량 상한(15초) 도달 -> 즉시 'failed' 반환
  assert.equal(timers.active.size, 1);
  timers.fireAll();

  const outcome = await pending;
  assert.equal(outcome, 'failed');
  assert.equal(timers.active.size, 0, '타임아웃 종료 후 활성 타이머 0건');

  // 뒤늦게 seq=3이 ok로 끝나도 이미 종료된 호출에 영향 없음
  s3.resolve('ok');
});

test('runSyncStateAfterAction: 조기 실패 뒤 추월 GET이 상한 내 200 ok로 복구되면 ok 반환 및 타이머 정리', async () => {
  const timers = createFakeTimerHub();
  let issued = 0;
  const tracker: RefreshTrackerState = { appliedSeq: 0, appliedOutcome: null, inFlight: new Map() };

  const s1 = createDeferred<RefreshStateOutcome>();
  const s2 = createDeferred<RefreshStateOutcome>();

  const pending = runSyncStateAfterAction({
    getIssuedSeq: () => issued,
    tracker,
    refreshState: () => {
      issued += 1; // seq=1
      tracker.inFlight.set(1, s1.promise);
      return s1.promise;
    },
    scheduleTimeout: timers.scheduleTimeout,
    cancelTimeout: timers.cancelTimeout,
  });

  issued = 2;
  tracker.inFlight.set(2, s2.promise);
  tracker.inFlight.delete(1);
  tracker.appliedSeq = 1;
  tracker.appliedOutcome = 'failed';
  s1.resolve('failed');

  await Promise.resolve();
  tracker.inFlight.delete(2);
  tracker.appliedSeq = 2;
  tracker.appliedOutcome = 'ok';
  s2.resolve('ok');

  const outcome = await pending;
  assert.equal(outcome, 'ok');
  assert.equal(timers.active.size, 0);
});

test('runSyncStateAfterAction: 선행 GET(appliedSeq < minSeq)만 반영되고 후속 GET이 낮은 revision으로 ignored되면 fail-closed failed를 반환한다', async () => {
  const timers = createFakeTimerHub();
  let issued = 5;
  // seq=5(선행 GET)가 더 높은 revision으로 이미 반영된 상태
  const tracker: RefreshTrackerState = { appliedSeq: 5, appliedOutcome: 'ok', inFlight: new Map() };

  const outcome = await runSyncStateAfterAction({
    getIssuedSeq: () => issued,
    tracker,
    refreshState: async () => {
      issued += 1; // seq=6 (minSeq=6)
      // seq=5보다 낮은 revision 응답이 도착해 ignored 반환, appliedSeq는 5 유지
      return 'ignored';
    },
    scheduleTimeout: timers.scheduleTimeout,
    cancelTimeout: timers.cancelTimeout,
  });

  assert.equal(outcome, 'failed');
  assert.equal(timers.active.size, 0);
});

test('runSyncStateAfterAction: 추월 GET(minSeq + 1)이 ok/restarted로 이미 반영된 경우 미결 정기 폴링(minSeq + 2) 대기 없이 즉시 반환한다', async () => {
  for (const expected of ['ok', 'restarted'] as const) {
    const timers = createFakeTimerHub();
    let issued = 10; // minSeq = 11
    const tracker: RefreshTrackerState = { appliedSeq: 10, appliedOutcome: 'ok', inFlight: new Map() };
    const initialDeferred = createDeferred<RefreshStateOutcome>();
    const periodicPollDeferred = createDeferred<RefreshStateOutcome>();

    const pending = runSyncStateAfterAction({
      getIssuedSeq: () => issued,
      tracker,
      refreshState: () => {
        issued += 1; // seq=11 (minSeq)
        tracker.inFlight.set(11, initialDeferred.promise);
        return initialDeferred.promise;
      },
      scheduleTimeout: timers.scheduleTimeout,
      cancelTimeout: timers.cancelTimeout,
    });

    // 추월 선행 GET(seq=12)이 먼저 완료되어 최신 상태를 성공 반영함
    issued = 12;
    tracker.appliedSeq = 12;
    tracker.appliedOutcome = expected;

    // 직후 3초 정기 폴링(seq=13)이 시작되어 미결 Promise로 inFlight에 존재함
    issued = 13;
    tracker.inFlight.set(13, periodicPollDeferred.promise);

    // 초기 요청(seq=11)은 appliedSeq(12)에 추월되어 ignored로 종료
    tracker.inFlight.delete(11);
    initialDeferred.resolve('ignored');

    // 미결 periodicPollDeferred를 resolve하지 않은 상태에서도 즉시 expected를 반환해야 함
    const outcome = await pending;
    assert.equal(outcome, expected);
    assert.equal(timers.active.size, 0, '조기 반환 시 타이머가 반드시 정리되어야 함');
  }
});

test('runSyncStateAfterAction: 추월 선행 기록이 failed면 ignored 후에도 후속 inFlight GET 완료를 계속 대기한다', async () => {
  const timers = createFakeTimerHub();
  let issued = 20; // minSeq = 21
  const tracker: RefreshTrackerState = { appliedSeq: 20, appliedOutcome: 'ok', inFlight: new Map() };
  const initialDeferred = createDeferred<RefreshStateOutcome>();
  const followUpDeferred = createDeferred<RefreshStateOutcome>();

  const pending = runSyncStateAfterAction({
    getIssuedSeq: () => issued,
    tracker,
    refreshState: () => {
      issued += 1; // seq=21
      tracker.inFlight.set(21, initialDeferred.promise);
      return initialDeferred.promise;
    },
    scheduleTimeout: timers.scheduleTimeout,
    cancelTimeout: timers.cancelTimeout,
  });

  // seq=22(예: resume 무효화 또는 추월 GET 실패)가 failed로 적용되고 seq=23 복구 GET이 진행 중
  issued = 22;
  tracker.appliedSeq = 22;
  tracker.appliedOutcome = 'failed';
  issued = 23;
  tracker.inFlight.set(23, followUpDeferred.promise);

  // seq=21이 ignored로 끝나도 appliedOutcome이 failed이므로 조기 반환하지 않고 seq=23을 대기
  tracker.inFlight.delete(21);
  initialDeferred.resolve('ignored');

  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  // `Promise.race` 해소 → `pending` 완료 → `.then` 관찰까지 3틱 마이크로태스크 여유를 두고 미결 유지를 확인한다.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, 'appliedOutcome=failed인 경우 후속 inFlight 대기 불변식을 유지해야 함');

  tracker.inFlight.delete(23);
  tracker.appliedSeq = 23;
  tracker.appliedOutcome = 'ok';
  followUpDeferred.resolve('ok');

  const outcome = await pending;
  assert.equal(outcome, 'ok');
  assert.equal(timers.active.size, 0);
});

test('runSyncStateAfterAction: 후속 대기 중 연쇄 추월 GET이 ok로 완료되어 ignored된 경우에도 미결 정기 폴링 대기 없이 즉시 반환한다', async () => {
  const timers = createFakeTimerHub();
  let issued = 30; // minSeq = 31
  const tracker: RefreshTrackerState = { appliedSeq: 30, appliedOutcome: 'ok', inFlight: new Map() };
  const s31 = createDeferred<RefreshStateOutcome>();
  const s32 = createDeferred<RefreshStateOutcome>();
  const periodicPoll = createDeferred<RefreshStateOutcome>();

  const pending = runSyncStateAfterAction({
    getIssuedSeq: () => issued,
    tracker,
    refreshState: () => {
      issued += 1; // seq=31
      tracker.inFlight.set(31, s31.promise);
      return s31.promise;
    },
    scheduleTimeout: timers.scheduleTimeout,
    cancelTimeout: timers.cancelTimeout,
  });

  // seq=31이 조기 실패하고 seq=32 대기 진입
  issued = 32;
  tracker.inFlight.set(32, s32.promise);
  tracker.inFlight.delete(31);
  tracker.appliedSeq = 31;
  tracker.appliedOutcome = 'failed';
  s31.resolve('failed');
  // Promise.race 해소 및 루프 진입(s32 대기 등록)까지 마이크로태스크를 진행
  await Promise.resolve();
  await Promise.resolve();

  // seq=32 대기 중 seq=33이 추월 성공하고, seq=34 정기 폴링이 미결로 진입
  issued = 33;
  tracker.appliedSeq = 33;
  tracker.appliedOutcome = 'ok';
  issued = 34;
  tracker.inFlight.set(34, periodicPoll.promise);

  tracker.inFlight.delete(32);
  s32.resolve('ignored');

  const outcome = await pending;
  assert.equal(outcome, 'ok');
  assert.equal(timers.active.size, 0);
});

test('createAppResumeController: 느린 네트워크 visible → hidden → visible 빠른 연속 전환 시 재관측 건너뛰기 및 구 응답 역전 차단', async () => {
  const requests = { issued: 1, applied: 1 };
  const tracker: RefreshTrackerState = { appliedSeq: 1, appliedOutcome: 'ok', inFlight: new Map() };
  const resumeInFlightSeqRef: { current: number | null } = { current: null };
  const resumeAbortRef: { current: AbortController | null } = { current: null };

  let appliedLabel = 'initial';
  let invalidateCount = 0;
  let pollingActive = false;

  interface PendingFetch {
    seq: number;
    signal?: AbortSignal;
    deferred: ReturnType<typeof createDeferred<{ label: string }>>;
    promise: Promise<RefreshStateOutcome>;
  }
  const fetches: PendingFetch[] = [];

  // App.tsx의 refreshState 단조 시퀀스·finally 조건부 해제 계약을 그대로 재현
  const refreshState = (externalSignal?: AbortSignal): Promise<RefreshStateOutcome> => {
    const seq = ++requests.issued;
    const deferred = createDeferred<{ label: string }>();
    const run = (async (): Promise<RefreshStateOutcome> => {
      try {
        const payload = await deferred.promise;
        if (seq < requests.applied) return 'ignored';
        requests.applied = seq;
        appliedLabel = payload.label;
        tracker.appliedSeq = seq;
        tracker.appliedOutcome = 'ok';
        return 'ok';
      } catch {
        if (seq < requests.applied) return 'ignored';
        requests.applied = seq;
        tracker.appliedSeq = seq;
        tracker.appliedOutcome = 'failed';
        return 'failed';
      } finally {
        tracker.inFlight.delete(seq);
        if (resumeInFlightSeqRef.current === seq) {
          resumeInFlightSeqRef.current = null;
          if (resumeAbortRef.current && externalSignal === resumeAbortRef.current.signal) {
            resumeAbortRef.current = null;
          }
        }
      }
    })();
    tracker.inFlight.set(seq, run);
    fetches.push({ seq, signal: externalSignal, deferred, promise: run });
    return run;
  };

  const controller = createAppResumeController({
    requests,
    tracker,
    resumeInFlightSeqRef,
    resumeAbortRef,
    invalidateResume: () => {
      invalidateCount += 1;
    },
    refreshState,
    startPolling: () => {
      pollingActive = true;
    },
    stopPolling: () => {
      pollingActive = false;
    },
  });

  // 1) 첫 번째 visible 복귀: 요청 A 발행
  controller.resume();
  assert.equal(fetches.length, 1);
  assert.equal(invalidateCount, 1);
  assert.equal(pollingActive, true);
  const reqA = fetches[0];
  assert.equal(reqA.signal?.aborted, false);
  assert.equal(resumeInFlightSeqRef.current, reqA.seq);

  // 동일 복귀 시점의 중복 pageshow(persisted)는 추가 요청 없이 중복 차단 유지
  controller.resume();
  assert.equal(fetches.length, 1, '동일 복귀 시점의 중복 resume은 1회로 병합되어야 함');

  // 2) 요청 A가 느린 네트워크에서 아직 in-flight인 채로 즉시 hidden 전환
  controller.onHide();
  assert.equal(pollingActive, false);
  assert.equal(reqA.signal?.aborted, true, 'hidden 전환 시 진행 중 복귀 요청을 AbortController로 취소해야 함');
  assert.equal(resumeInFlightSeqRef.current, null);
  assert.equal(resumeAbortRef.current, null);

  // 3) 직후 두 번째 visible 복귀: 이전 취소된 seq 때문에 건너뛰지 않고 즉시 요청 B 발행
  controller.resume();
  assert.equal(fetches.length, 2, 'hidden 후 재복귀 시 새 재관측 요청을 건너뛰면 안 됨');
  assert.equal(invalidateCount, 2);
  const reqB = fetches[1];
  assert.equal(reqB.signal?.aborted, false);
  assert.equal(resumeInFlightSeqRef.current, reqB.seq);

  // 4) 요청 B가 먼저 신 상태로 완료
  reqB.deferred.resolve({ label: 'fresh-state-B' });
  assert.equal(await reqB.promise, 'ok');
  assert.equal(appliedLabel, 'fresh-state-B');
  assert.equal(resumeInFlightSeqRef.current, null);
  assert.equal(resumeAbortRef.current, null);

  // 5) 요청 A가 AbortSignal을 무시하고 뒤늦게 구 상태로 도착해도 신 상태를 덮어쓰지 않음
  reqA.deferred.resolve({ label: 'stale-state-A' });
  assert.equal(await reqA.promise, 'ignored');
  assert.equal(appliedLabel, 'fresh-state-B', '지연 도착한 구 응답이 최신 상태를 덮어쓰면 안 됨');
});

test('createAppResumeController: 구 요청이 신 요청 완료 전에 늦게 응답해도 신 요청의 resumeInFlightSeqRef나 상태를 건드리지 않는다', async () => {
  const requests = { issued: 0, applied: 0 };
  const tracker: RefreshTrackerState = { appliedSeq: 0, appliedOutcome: null, inFlight: new Map() };
  const resumeInFlightSeqRef: { current: number | null } = { current: null };
  const resumeAbortRef: { current: AbortController | null } = { current: null };
  let appliedLabel = 'none';

  const pending: { seq: number; deferred: ReturnType<typeof createDeferred<string>>; promise: Promise<RefreshStateOutcome> }[] = [];
  const refreshState = (): Promise<RefreshStateOutcome> => {
    const seq = ++requests.issued;
    const deferred = createDeferred<string>();
    const run = (async (): Promise<RefreshStateOutcome> => {
      try {
        const label = await deferred.promise;
        if (seq < requests.applied) return 'ignored';
        requests.applied = seq;
        appliedLabel = label;
        tracker.appliedSeq = seq;
        tracker.appliedOutcome = 'ok';
        return 'ok';
      } finally {
        tracker.inFlight.delete(seq);
        if (resumeInFlightSeqRef.current === seq) {
          resumeInFlightSeqRef.current = null;
        }
      }
    })();
    tracker.inFlight.set(seq, run);
    pending.push({ seq, deferred, promise: run });
    return run;
  };

  const controller = createAppResumeController({
    requests,
    tracker,
    resumeInFlightSeqRef,
    resumeAbortRef,
    invalidateResume: () => {},
    refreshState,
    startPolling: () => {},
    stopPolling: () => {},
  });

  controller.resume(); // req1
  controller.onHide();
  controller.resume(); // req2
  assert.equal(pending.length, 2);
  const [req1, req2] = pending;

  // req2 진행 중에 req1이 먼저 해소돼도 req1은 ignored이며 req2의 resumeInFlightSeqRef를 덮어지우지 않음
  req1.deferred.resolve('stale-1');
  assert.equal(await req1.promise, 'ignored');
  assert.equal(appliedLabel, 'none');
  assert.equal(resumeInFlightSeqRef.current, req2.seq, '구 요청 finally가 신 요청 seq를 해제하면 안 됨');

  req2.deferred.resolve('fresh-2');
  assert.equal(await req2.promise, 'ok');
  assert.equal(appliedLabel, 'fresh-2');
  assert.equal(resumeInFlightSeqRef.current, null);
});

test('createAppResumeController: 요청 예외·취소·동기 throw 모든 경로에서 resumeInFlightSeqRef가 영구 잠기지 않는다', async () => {
  const requests = { issued: 0, applied: 0 };
  const tracker: RefreshTrackerState = { appliedSeq: 0, appliedOutcome: null, inFlight: new Map() };
  const resumeInFlightSeqRef: { current: number | null } = { current: null };
  const resumeAbortRef: { current: AbortController | null } = { current: null };

  let mode: 'reject' | 'sync-throw' | 'ok' = 'reject';
  let calls = 0;

  const controller = createAppResumeController({
    requests,
    tracker,
    resumeInFlightSeqRef,
    resumeAbortRef,
    invalidateResume: () => {},
    refreshState: () => {
      calls += 1;
      const seq = ++requests.issued;
      if (mode === 'sync-throw') {
        throw new Error('sync_failure');
      }
      if (mode === 'reject') {
        const rejected = Promise.reject(new Error('network_error'));
        tracker.inFlight.set(seq, rejected);
        void rejected.catch(() => {
          tracker.inFlight.delete(seq);
        });
        return rejected;
      }
      const ok = Promise.resolve<'ok'>('ok');
      tracker.inFlight.set(seq, ok);
      void ok.finally(() => {
        tracker.inFlight.delete(seq);
      });
      return ok;
    },
    startPolling: () => {},
    stopPolling: () => {},
  });

  // 1) 비동기 reject 경로
  controller.resume();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(resumeInFlightSeqRef.current, null, '비동기 reject 후 resumeInFlightSeqRef 해제 필요');
  assert.equal(resumeAbortRef.current, null);

  // 2) 동기 throw 경로
  mode = 'sync-throw';
  assert.throws(() => controller.resume(), /sync_failure/);
  assert.equal(resumeInFlightSeqRef.current, null, '동기 throw 후에도 resumeInFlightSeqRef 해제 필요');
  assert.equal(resumeAbortRef.current, null);

  // 3) 복구 후 다음 resume이 영구 잠김 없이 정상 실행
  mode = 'ok';
  controller.resume();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 3);
  assert.equal(resumeInFlightSeqRef.current, null);
  assert.equal(resumeAbortRef.current, null);
});
