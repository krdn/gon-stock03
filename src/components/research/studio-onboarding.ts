/**
 * 전략 스튜디오(`/strategies`) 초보자 온보딩 가이드 · 8개 탭 역할 안내 순수 데이터 및 스토리지 헬퍼.
 * - UI 컴포넌트와 분리해 단위 테스트가 가능하도록 순수 함수·불변 상수로 구성한다.
 * - `localStorage`가 비활성·차단(`SecurityError` 등)된 환경에서도 예외 없이 안전하게 동작한다.
 */
import type { StudioTabId } from './research-helpers';

/** `/strategies` 초보자 온보딩 패널 닫힘 상태를 보존하는 `localStorage` 키. */
export const STUDIO_ONBOARDING_STORAGE_KEY = 'gon-stock03.strategies.onboarding.dismissed.v1';

/** 브라우저 `Storage` 최소 호환 인터페이스(테스트 주입용). */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 8개 탭 3묶음 안내 그룹 식별자. */
export type StudioTabGroupId = 'daily' | 'factory' | 'observation';

/** 온보딩 지도 내 탭 이동 버튼 항목. */
export interface StudioTabGroupItem {
  readonly id: StudioTabId;
  readonly label: string;
}

/** 온보딩 "8개 탭 3묶음 한눈에 지도" 그룹 메타데이터. */
export interface StudioTabGroup {
  readonly id: StudioTabGroupId;
  readonly stepBadge: string;
  readonly title: string;
  readonly subtitle: string;
  readonly showFlowArrows: boolean;
  readonly tabs: readonly StudioTabGroupItem[];
}

/** 탭 상단 안전 수준 분류(`읽기·실험 전용 · 주문 0건` vs `DEMO·모의 조작 · 실거래 잠금`). */
export type StudioTabSafetyKind = 'read-only' | 'paper-control';

/** 탭 상단 권장 수준 분류(`매일 추천` / `관찰용` / `심화 연구용`). */
export type StudioTabRecommendation = 'daily' | 'observe' | 'advanced';

/** 각 탭 패널 상단 1줄 역할 안내(`StudioTabGuideStrip`) 정의. */
export interface StudioTabGuide {
  readonly tabId: StudioTabId;
  readonly title: string;
  readonly analogy: string;
  readonly safetyKind: StudioTabSafetyKind;
  readonly safetyLabel: '읽기·실험 전용 · 주문 0건' | 'DEMO·모의 조작 · 실거래 잠금';
  readonly recommendation: StudioTabRecommendation;
  readonly recommendationLabel: '매일 추천' | '관찰용' | '심화 연구용';
}

/** 8개 탭을 초보자 관점의 3묶음으로 정리한 한눈에 지도. */
export const STUDIO_TAB_GROUPS: readonly StudioTabGroup[] = [
  {
    id: 'daily',
    stepBadge: '① 매일 쓰는 2개 탭',
    title: '일상 확인과 내 전략 ON/OFF',
    subtitle: '평소 현황 확인과 모의 전략 관리는 이 2개 탭만 보셔도 충분합니다.',
    showFlowArrows: false,
    tabs: [
      { id: 'overview', label: '개요' },
      { id: 'operations', label: '운영 전략' },
    ],
  },
  {
    id: 'factory',
    stepBadge: '② 전략 만들고 시험 치는 공장 5개 탭',
    title: '자동 발굴 · 조립 · 안전 시험 · 검증 · 예선',
    subtitle: '평소엔 안 보셔도 됩니다. 연구실이 후보 전략을 만들고 검증하는 단계입니다.',
    showFlowArrows: true,
    tabs: [
      { id: 'evolution', label: '진화 랩' },
      { id: 'genomes', label: '게놈 빌더' },
      { id: 'guardrails', label: '가드레일 Ablation' },
      { id: 'validation', label: '검증 랩' },
      { id: 'arena', label: '아레나·승격' },
    ],
  },
  {
    id: 'observation',
    stepBadge: '③ 별도 관찰실',
    title: 'AI 점수표 구경 공간',
    subtitle: '관찰 전용 · 주문 0건. AI 모델 검증 결과와 오늘 종목 점수를 읽기 전용으로 확인합니다.',
    showFlowArrows: false,
    tabs: [{ id: 'ai-alpha', label: 'AI Alpha Lab' }],
  },
] as const;

/** 8개 탭 각각의 상단 1줄 일상 한국어 비유 · 안전 배지 · 권장 수준 배지 정의. */
export const STUDIO_TAB_GUIDES: Readonly<Record<StudioTabId, StudioTabGuide>> = {
  overview: {
    tabId: 'overview',
    title: '개요',
    analogy: '오늘 연구 현황과 내 모의 전략 상태를 한눈에 살피는 종합 안내판입니다.',
    safetyKind: 'paper-control',
    safetyLabel: 'DEMO·모의 조작 · 실거래 잠금',
    recommendation: 'daily',
    recommendationLabel: '매일 추천',
  },
  evolution: {
    tabId: 'evolution',
    title: '진화 랩',
    analogy: '과거 데이터로 여러 전략 후보를 자동으로 겨루고 개선하는 실험실입니다.',
    safetyKind: 'read-only',
    safetyLabel: '읽기·실험 전용 · 주문 0건',
    recommendation: 'advanced',
    recommendationLabel: '심화 연구용',
  },
  genomes: {
    tabId: 'genomes',
    title: '게놈 빌더',
    analogy: '매매 신호와 손실 방어 장치를 레고 블록처럼 조립·비교하는 설계 작업대입니다.',
    safetyKind: 'read-only',
    safetyLabel: '읽기·실험 전용 · 주문 0건',
    recommendation: 'advanced',
    recommendationLabel: '심화 연구용',
  },
  guardrails: {
    tabId: 'guardrails',
    title: '가드레일 Ablation',
    analogy: '손실 방어 안전장치를 켰을 때와 껐을 때의 차이를 나란히 비교하는 시험실입니다.',
    safetyKind: 'read-only',
    safetyLabel: '읽기·실험 전용 · 주문 0건',
    recommendation: 'advanced',
    recommendationLabel: '심화 연구용',
  },
  validation: {
    tabId: 'validation',
    title: '검증 랩',
    analogy: '전략이 우연한 운인지 진짜 실력인지 여러 구간과 높은 비용으로 채점하는 시험장입니다.',
    safetyKind: 'read-only',
    safetyLabel: '읽기·실험 전용 · 주문 0건',
    recommendation: 'advanced',
    recommendationLabel: '심화 연구용',
  },
  arena: {
    tabId: 'arena',
    title: '아레나·승격',
    analogy: '후보 전략들이 같은 모의 시세로 예선을 치르고 승격 자격을 심사받는 경기장입니다.',
    safetyKind: 'read-only',
    safetyLabel: '읽기·실험 전용 · 주문 0건',
    recommendation: 'advanced',
    recommendationLabel: '심화 연구용',
  },
  'ai-alpha': {
    tabId: 'ai-alpha',
    title: 'AI Alpha Lab',
    analogy: 'AI 모델의 검증 통과 여부와 종목 점수표를 유리창 너머로 구경하는 관찰실입니다.',
    safetyKind: 'read-only',
    safetyLabel: '읽기·실험 전용 · 주문 0건',
    recommendation: 'observe',
    recommendationLabel: '관찰용',
  },
  operations: {
    tabId: 'operations',
    title: '운영 전략',
    analogy: '내 연습용 DEMO와 KIS 모의 전략을 만들고 켜거나 끄는 실제 조종석입니다.',
    safetyKind: 'paper-control',
    safetyLabel: 'DEMO·모의 조작 · 실거래 잠금',
    recommendation: 'daily',
    recommendationLabel: '매일 추천',
  },
};

/**
 * 탭 ID에 해당하는 1줄 역할 안내 정보를 반환한다.
 * @param tabId 전략 스튜디오 탭 식별자
 */
export function getStudioTabGuide(tabId: StudioTabId): StudioTabGuide {
  return STUDIO_TAB_GUIDES[tabId];
}

/**
 * 현재 환경(`demo` | `kis-paper`)을 유지한 쉬운 전략(`/strategies-easy`) 이동 경로를 생성한다.
 * @param environment 현재 전략 환경
 */
export function buildEasyStrategiesHref(environment: 'demo' | 'kis-paper'): string {
  return `/strategies-easy?environment=${encodeURIComponent(environment)}`;
}

/** 전역 `localStorage`를 예외 안전하게 조회한다. */
function resolveDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
      return null;
    }
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

/**
 * 초보자 온보딩 패널의 초기 열림 상태를 읽는다.
 * - 최초 방문(키 미존재)이거나 스토리지가 비활성/오류인 경우 `true`(펼침)를 반환한다.
 * - 사용자가 명시적으로 닫은 값(`'1'` 또는 `'true'`)이 저장된 경우에만 `false`(접힘)를 반환한다.
 * @param storage 선택적 스토리지 구현체(미지정 시 브라우저 `localStorage`)
 */
export function readStudioOnboardingOpen(storage?: StorageLike | null): boolean {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return true;
  try {
    const raw = target.getItem(STUDIO_ONBOARDING_STORAGE_KEY);
    return raw !== '1' && raw !== 'true';
  } catch {
    return true;
  }
}

/**
 * 초보자 온보딩 패널의 열림/닫힘 상태를 저장한다.
 * - 예외(보안 정책·용량 초과 등)가 발생해도 전파하지 않고 `false`를 반환한다.
 * @param open `true`이면 펼침(`'0'`), `false`이면 닫힘(`'1'`) 저장
 * @param storage 선택적 스토리지 구현체(미지정 시 브라우저 `localStorage`)
 */
export function writeStudioOnboardingOpen(open: boolean, storage?: StorageLike | null): boolean {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return false;
  try {
    target.setItem(STUDIO_ONBOARDING_STORAGE_KEY, open ? '0' : '1');
    return true;
  } catch {
    return false;
  }
}
