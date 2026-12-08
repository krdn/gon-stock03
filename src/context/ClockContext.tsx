import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { usePageVisibility } from '../lib/usePageVisibility.ts';

/** 서버 단조 시계 계산의 기준이 되는 불변 스냅샷(서버 관측·무효화 시에만 갱신). */
export interface ClockSource {
  trusted: boolean;
  observedAt: number;
  receivedAt: number;
  displayFloor: number;
}

/** 초기 미관측 상태의 신뢰 불가 시계 스냅샷. */
export const UNTRUSTED_CLOCK_SOURCE: ClockSource = {
  trusted: false,
  observedAt: -Infinity,
  receivedAt: 0,
  displayFloor: 0,
};

/**
 * 단조 시계 스냅샷과 현재 `performance.now()`로부터 서버 기준 시각(epoch ms)을 산출한다.
 * 신뢰할 수 있는 관측이 없으면 기기 시계로 폴백하지 않고 `NaN`을 반환한다.
 */
export function computeServerNow(source: ClockSource, nowPerfMs = performance.now()): number {
  if (!source.trusted || !Number.isFinite(source.observedAt)) return NaN;
  return Math.max(source.displayFloor, source.observedAt + (nowPerfMs - source.receivedAt));
}

/** 1초 시계 갱신 주기(ms). */
export const CLOCK_TICK_INTERVAL_MS = 1000;

/**
 * 1초 주기 서버 기준 시각(`serverNow`) 전용 컨텍스트.
 * `WorkbenchContext`와 분리하여 시계 계산이 실제로 필요한 컴포넌트만 매초 리렌더되도록 격리한다.
 */
export const ClockContext = createContext<number>(NaN);

export interface ClockProviderProps {
  source: ClockSource;
  children: ReactNode;
}

/**
 * 서버 단조 시계(`serverNow`)를 1초 주기로 공급하는 전용 Provider.
 * - 탭이 숨김 상태(`hidden`)일 때는 1초 타이머를 일시 정지해 불필요한 CPU·리렌더를 차단한다.
 * - 탭이 다시 표시(`visible`)되면 즉시 현재 단조 시각으로 재계산하고 1초 타이머를 재개한다.
 * - `children` 참조가 유지되므로 `ClockContext`를 구독하지 않는 하위 트리는 매초 리렌더되지 않는다.
 */
export function ClockProvider({ source, children }: ClockProviderProps) {
  const isVisible = usePageVisibility();
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!source.trusted || !isVisible) return;
    // isVisible(false -> true) 또는 source 변경 렌더에서 이미 최신 단조 시각이 반영되므로, 1초 주기 타이머만 시작한다.
    const timer = window.setInterval(() => {
      setTick(value => value + 1);
    }, CLOCK_TICK_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [source.trusted, isVisible]);

  const serverNow = computeServerNow(source);
  return <ClockContext.Provider value={serverNow}>{children}</ClockContext.Provider>;
}

/**
 * 현재 서버 단조 기준 시각(`serverNow`, epoch ms 또는 신뢰 불가 시 `NaN`)을 구독한다.
 * 1초 주기 시각·만료·경과 시간 계산이 필요한 컴포넌트에서만 호출한다.
 */
export function useServerNow(): number {
  return useContext(ClockContext);
}
