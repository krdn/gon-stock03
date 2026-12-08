import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isDocumentVisible, subscribePageVisibility, usePageVisibility } from '../src/lib/usePageVisibility.ts';
import {
  CLOCK_TICK_INTERVAL_MS,
  ClockProvider,
  UNTRUSTED_CLOCK_SOURCE,
  computeServerNow,
  useServerNow,
  type ClockSource,
} from '../src/context/ClockContext.tsx';
import { buildRiskMorningFetchKey, type RiskMorningFetchContext } from '../src/lib/risk-morning-key.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function withMockDocument(initialState: 'visible' | 'hidden' | 'prerender', run: (api: {
  setState: (next: 'visible' | 'hidden' | 'prerender') => void;
  dispatchVisibilityChange: () => void;
  listenerCount: () => number;
}) => void) {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let state: 'visible' | 'hidden' | 'prerender' = initialState;
  const listeners = new Set<() => void>();
  const mockDoc = {
    get visibilityState() {
      return state;
    },
    addEventListener(type: string, cb: () => void) {
      if (type === 'visibilitychange') listeners.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      if (type === 'visibilitychange') listeners.delete(cb);
    },
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: mockDoc,
  });
  try {
    run({
      setState(next) {
        state = next;
      },
      dispatchVisibilityChange() {
        for (const cb of [...listeners]) cb();
      },
      listenerCount() {
        return listeners.size;
      },
    });
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'document', prevDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
}

test('usePageVisibility: SSR/Node 환경(document 미정의)에서 안전하게 true를 반환하고 no-op 구독 해제를 제공한다', () => {
  assert.equal(typeof document, 'undefined');
  assert.equal(isDocumentVisible(), true);
  const unsub = subscribePageVisibility(() => {});
  assert.equal(typeof unsub, 'function');
  assert.doesNotThrow(() => unsub());

  function Probe() {
    const visible = usePageVisibility();
    return React.createElement('span', null, visible ? 'visible' : 'hidden');
  }
  const html = renderToStaticMarkup(React.createElement(Probe));
  assert.equal(html, '<span>visible</span>');
});

test('usePageVisibility: document.visibilityState 변화 감지 및 구독 해제 시 리스너 누수 0건', () => {
  withMockDocument('visible', api => {
    assert.equal(isDocumentVisible(), true);
    let calls = 0;
    const unsub = subscribePageVisibility(() => {
      calls += 1;
    });
    assert.equal(api.listenerCount(), 1);

    api.setState('hidden');
    assert.equal(isDocumentVisible(), false);
    api.dispatchVisibilityChange();
    assert.equal(calls, 1);

    api.setState('prerender');
    assert.equal(isDocumentVisible(), true);

    api.setState('visible');
    assert.equal(isDocumentVisible(), true);
    api.dispatchVisibilityChange();
    assert.equal(calls, 2);

    unsub();
    assert.equal(api.listenerCount(), 0, '구독 해제 후 리스너가 남아 있으면 안 됨');
    api.dispatchVisibilityChange();
    assert.equal(calls, 2);
  });
});

test('ClockContext: computeServerNow는 미신뢰 시계에서 NaN을 반환하고 신뢰 시계에서는 단조 하한(displayFloor)을 보존한다', () => {
  assert.equal(CLOCK_TICK_INTERVAL_MS, 1000);
  assert.ok(Number.isNaN(computeServerNow(UNTRUSTED_CLOCK_SOURCE, 5000)));
  assert.ok(
    Number.isNaN(
      computeServerNow(
        { trusted: true, observedAt: NaN, receivedAt: 100, displayFloor: 1_700_000_000_000 },
        200,
      ),
    ),
  );

  const baseObserved = Date.UTC(2026, 11, 8, 1, 0, 0);
  const source: ClockSource = {
    trusted: true,
    observedAt: baseObserved,
    receivedAt: 1000,
    displayFloor: baseObserved + 2500,
  };
  // 경과 1000ms(base + 1000)는 displayFloor(base + 2500)보다 작으므로 displayFloor로 클램프
  assert.equal(computeServerNow(source, 2000), baseObserved + 2500);
  // 경과 4000ms(base + 4000)는 displayFloor보다 크므로 단조 진행값 반환
  assert.equal(computeServerNow(source, 5000), baseObserved + 4000);
});

test('ClockProvider: useServerNow 소비자에만 서버 기준 시각을 공급한다(SSR 안전 검증)', () => {
  const baseObserved = Date.UTC(2026, 11, 8, 2, 0, 0);
  const source: ClockSource = {
    trusted: true,
    observedAt: baseObserved,
    receivedAt: performance.now(),
    displayFloor: baseObserved,
  };
  function ClockReader() {
    const serverNow = useServerNow();
    return React.createElement('time', null, Number.isFinite(serverNow) ? 'valid' : 'invalid');
  }

  const validHtml = renderToStaticMarkup(
    React.createElement(ClockProvider, { source, children: React.createElement(ClockReader) }),
  );
  assert.equal(validHtml, '<time>valid</time>');

  const untrustedHtml = renderToStaticMarkup(
    React.createElement(ClockProvider, { source: UNTRUSTED_CLOCK_SOURCE, children: React.createElement(ClockReader) }),
  );
  assert.equal(untrustedHtml, '<time>invalid</time>');
});

test('buildRiskMorningFetchKey: DEMO/비연결은 null, 평상시 3초 status.observedAt 폴링에는 불변, 의미 있는 컨텍스트 변경에만 갱신', () => {
  const base: RiskMorningFetchContext = {
    demo: false,
    available: true,
    serverInstanceId: 'srv-1',
    paperRiskDay: '20261208',
    currentSeoulDay: '2026-12-08',
    connectionObservedAt: '2026-12-08T01:00:00.000Z',
    stateRevision: 10,
    eventsLength: 3,
    latestEventId: 'evt-3',
    latestEventTime: '2026-12-08T01:00:00.000Z',
    reloadToken: 0,
  };

  assert.equal(buildRiskMorningFetchKey({ ...base, demo: true }), null);
  assert.equal(buildRiskMorningFetchKey({ ...base, available: false }), null);

  const key0 = buildRiskMorningFetchKey(base);
  assert.ok(key0 !== null);

  // 3초 상태 폴링으로 status.observedAt만 바뀌는 상황에서는 RiskMorningFetchContext에 해당 필드가 없으므로 동일 키 유지
  assert.equal(buildRiskMorningFetchKey({ ...base }), key0);

  // 실제 의미 있는 컨텍스트 변경 시에는 모두 다른 키가 생성되어 재조회 트리거
  assert.notEqual(buildRiskMorningFetchKey({ ...base, serverInstanceId: 'srv-2' }), key0);
  assert.notEqual(buildRiskMorningFetchKey({ ...base, paperRiskDay: '20261209' }), key0);
  assert.notEqual(buildRiskMorningFetchKey({ ...base, currentSeoulDay: '2026-12-09' }), key0);
  assert.notEqual(buildRiskMorningFetchKey({ ...base, connectionObservedAt: '2026-12-08T01:05:00.000Z' }), key0);
  assert.notEqual(buildRiskMorningFetchKey({ ...base, stateRevision: 11 }), key0);
  assert.notEqual(buildRiskMorningFetchKey({ ...base, eventsLength: 4 }), key0);
  assert.notEqual(buildRiskMorningFetchKey({ ...base, latestEventId: 'evt-4' }), key0);
  assert.notEqual(buildRiskMorningFetchKey({ ...base, latestEventTime: '2026-12-08T01:00:05.000Z' }), key0);
  assert.notEqual(buildRiskMorningFetchKey({ ...base, reloadToken: 1 }), key0);
});

test('buildRiskMorningFetchKey: events 1,000건 포화 롤링 시(길이 불변) 신규 이벤트 유입에 키 갱신, status.observedAt 폴링에는 불변, reloadToken 증가 시 재조회 트리거', () => {
  // 서버 store.events()와 동일하게 최신 우선(newest-first) 정렬된 1,000건 배열 시뮬레이션
  const baseMs = Date.UTC(2026, 11, 8, 1, 0, 0);
  const events = Array.from({ length: 1000 }, (_, idx) => ({
    id: `paper:evt-${1000 - idx}`,
    time: new Date(baseMs - idx * 1000).toISOString(),
  }));
  assert.equal(events.length, 1000);

  const makeCtx = (evList: typeof events, reloadToken = 0): RiskMorningFetchContext => ({
    demo: false,
    available: true,
    serverInstanceId: 'srv-1',
    paperRiskDay: '20261208',
    currentSeoulDay: '2026-12-08',
    connectionObservedAt: '2026-12-08T01:00:00.000Z',
    stateRevision: 42,
    eventsLength: evList.length,
    latestEventId: evList[0]?.id ?? null,
    latestEventTime: evList[0]?.time ?? null,
    reloadToken,
  });

  const keyInitial = buildRiskMorningFetchKey(makeCtx(events, 0));
  assert.ok(keyInitial !== null);

  // status.observedAt만 3초마다 갱신되어도(컨텍스트 동일) 키 불변
  const keyAfterObservedAtPoll = buildRiskMorningFetchKey(makeCtx(events, 0));
  assert.equal(keyAfterObservedAtPoll, keyInitial);

  // 1,000건 상한 포화 후 가장 오래된 1건 탈락 + 신규 1건 유입(events.length === 1000 유지, stateRevision 불변)
  const rolledEvents = [
    { id: 'paper:evt-1001', time: new Date(baseMs + 3000).toISOString() },
    ...events.slice(0, 999),
  ];
  assert.equal(rolledEvents.length, 1000);
  const keyAfterRollingEvent = buildRiskMorningFetchKey(makeCtx(rolledEvents, 0));
  assert.notEqual(keyAfterRollingEvent, keyInitial, '1,000건 포화 롤링 시 최신 이벤트 식별자 변경으로 키가 갱신되어야 함');

  // 동일 타임스탬프에 다른 ID의 신규 이벤트가 선두에 추가돼도 키 갱신
  const sameTimeNewIdEvents = [
    { id: 'paper:evt-1002', time: rolledEvents[0].time },
    ...rolledEvents.slice(0, 999),
  ];
  assert.notEqual(
    buildRiskMorningFetchKey(makeCtx(sameTimeNewIdEvents, 0)),
    keyAfterRollingEvent,
  );

  // 초기 일시 실패 후 사용자 수동 새로고침(reloadToken 증가) 시 다른 필드가 동일해도 키 갱신
  const keyRetry1 = buildRiskMorningFetchKey(makeCtx(rolledEvents, 1));
  const keyRetry2 = buildRiskMorningFetchKey(makeCtx(rolledEvents, 2));
  assert.notEqual(keyRetry1, keyAfterRollingEvent);
  assert.notEqual(keyRetry2, keyRetry1);
});

test('성능·폴링 지혈 불변식: 루트 1초 타이머 분리, WorkbenchContext useMemo 안정화, /risk observedAt 제거, 4곳 visibilitychange 적용 확인', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  const contextSrc = fs.readFileSync(path.join(ROOT, 'src/context.tsx'), 'utf8');
  const opsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Operations.tsx'), 'utf8');
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.tsx'), 'utf8');
  const morningSrc = fs.readFileSync(path.join(ROOT, 'src/components/MorningPortfolio.tsx'), 'utf8');
  const evoSrc = fs.readFileSync(path.join(ROOT, 'src/components/research/EvolutionTab.tsx'), 'utf8');

  // 1) WorkbenchContext에서 serverNow 분리 및 App.tsx 루트 1초 타이머 제거 + useMemo 안정화
  assert.equal(/\bserverNow\s*:/.test(contextSrc), false, 'WorkbenchContext에 매초 변하는 serverNow가 남아 있으면 안 됨');
  assert.equal(/setInterval\([^)]*1000\)/.test(appSrc), false, 'App.tsx 루트에 1초 setInterval이 남아 있으면 안 됨');
  assert.match(appSrc, /<ClockProvider\s+source=\{clockSource\}>/);
  assert.match(appSrc, /const workbenchValue = useMemo<Workbench>/);
  assert.match(appSrc, /const act = useCallback/);
  assert.match(appSrc, /const actJson = useCallback/);

  // 2) /risk에서 로컬 status.observedAt 의존성 제거(connection.status.observedAt는 유지), 최신 이벤트/reloadToken 연결 및 요청 시퀀스 가드 적용
  assert.equal(/(?<!connection\.)\bstatus\.observedAt\b/.test(opsSrc), false, '/risk에 로컬 status.observedAt 의존성이 남아 있으면 안 됨');
  assert.match(opsSrc, /buildRiskMorningFetchKey/);
  assert.match(opsSrc, /latestEventId:\s*latestEvent\?\.id/);
  assert.match(opsSrc, /reloadToken:\s*morningReloadToken/);
  assert.match(opsSrc, /장전 상태 다시 확인/);
  assert.match(opsSrc, /morningRequestSeqRef/);

  // 3) 4곳 숨김 탭 폴링 정지 적용
  assert.match(appSrc, /isDocumentVisible/);
  assert.match(dashSrc, /usePageVisibility/);
  assert.match(morningSrc, /usePageVisibility/);
  assert.match(evoSrc, /usePageVisibility/);
});
