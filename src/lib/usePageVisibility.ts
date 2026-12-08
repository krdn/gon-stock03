import { useSyncExternalStore } from 'react';

/**
 * 현재 문서가 숨김(`hidden`) 상태가 아닌지 판정한다.
 * SSR 및 Node 단위 테스트 환경(`typeof document === 'undefined'`)에서는 안전하게 `true`를 반환한다.
 */
export function isDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true;
  return document.visibilityState !== 'hidden';
}

/**
 * `document`의 `visibilitychange` 이벤트를 구독하고 해제 함수를 반환한다.
 * SSR 및 Node 환경에서는 안전한 no-op 해제 함수를 반환한다.
 */
export function subscribePageVisibility(onStoreChange: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('visibilitychange', onStoreChange);
  return () => {
    document.removeEventListener('visibilitychange', onStoreChange);
  };
}

/**
 * 브라우저 탭 가시성(`document.visibilityState !== 'hidden'`)을 구독하는 공용 경량 훅.
 * - `useSyncExternalStore`를 사용해 리스너 누수와 동시 렌더링 불일치를 방지한다.
 * - 탭이 `hidden`일 때 `false`, `visible`(또는 `prerender`·SSR)일 때 `true`를 반환한다.
 */
export function usePageVisibility(): boolean {
  return useSyncExternalStore(
    subscribePageVisibility,
    isDocumentVisible,
    () => true,
  );
}
