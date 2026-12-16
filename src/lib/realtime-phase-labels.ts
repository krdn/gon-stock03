import type { RealtimeStatus } from '../../shared/realtime.ts';

/**
 * 실시간 WebSocket 단계별 표준 한국어 라벨 SSOT.
 * 대시보드·모의 매매·연결 설정·데이터 상태·설계실 등에서 공통으로 사용한다.
 */
export const REALTIME_PHASE_LABELS: Readonly<Record<RealtimeStatus['phase'], string>> = Object.freeze({
  stopped: '미연결',
  connecting: '연결 중',
  reconciling: 'REST 대조 필요',
  ready: 'REST 대조 완료',
  disconnected: '수신 중단',
  error: '오류',
});

/**
 * 실시간 단계 축약 라벨 (알림·이벤트 카드 등 짧은 슬롯 전용).
 * 표준 라벨 SSOT에서 `reconciling`/`ready`만 축약해 파생한다.
 */
export const REALTIME_PHASE_COMPACT_LABELS: Readonly<Record<RealtimeStatus['phase'], string>> = Object.freeze({
  ...REALTIME_PHASE_LABELS,
  reconciling: '대조 필요',
  ready: '대조 완료',
});

/**
 * 실시간 단계 가이드용 라벨 (`/guide` 상태 요약 문구 전용).
 * 표준 라벨 SSOT에서 `ready`/`disconnected`만 가이드 어휘로 파생한다.
 */
export const REALTIME_PHASE_GUIDE_LABELS: Readonly<Record<RealtimeStatus['phase'], string>> = Object.freeze({
  ...REALTIME_PHASE_LABELS,
  ready: '대조 완료',
  disconnected: '연결 끊김',
});

/**
 * 실시간 단계 접두 라벨 (`/trade` 시세 배지 등 문맥 접두가 필요한 자리 전용).
 */
export const REALTIME_PHASE_PREFIXED_LABELS: Readonly<Record<RealtimeStatus['phase'], string>> = Object.freeze({
  stopped: '실시간 미연결',
  connecting: '실시간 연결 중',
  reconciling: REALTIME_PHASE_LABELS.reconciling,
  ready: '실시간 정상',
  disconnected: '실시간 수신 중단',
  error: '실시간 오류',
});

/**
 * 실시간 단계에 대응하는 한국어 라벨을 안전하게 조회한다.
 * 단계 값이 없거나 미등록 값일 때는 지정된 폴백 문구(기본 `'상태 미확인'`)를 반환한다.
 */
export function getRealtimePhaseLabel(
  phase: RealtimeStatus['phase'] | null | undefined,
  fallback = '상태 미확인',
  labels: Readonly<Record<RealtimeStatus['phase'], string>> = REALTIME_PHASE_LABELS,
): string {
  if (!phase) return fallback;
  return labels[phase] ?? fallback;
}
