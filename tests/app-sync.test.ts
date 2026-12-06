import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNC_AFTER_ACTION_TIMEOUT_MS,
  runSyncStateAfterAction,
  type RefreshStateOutcome,
  type RefreshTrackerState,
  type SyncTimeoutHandle,
} from '../src/pages/orders-helpers.ts';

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
