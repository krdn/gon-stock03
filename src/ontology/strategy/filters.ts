/**
 * 전략 스튜디오 탐색기 필터링 순수 로직 (검색어 · 6계통 · 호환성 상태 · 실행/활성 상태).
 *
 * PM-04 / m4 프레젠테이션 모드 정책 경계:
 * - `query` 검색: 이미 마스킹된 공개 표시 문자열(`label`·`shortLabel`·`layer`·비민감 계층/지표 카테고리)만
 *   매칭해 원문 전략명·전략 ID·종목코드·파라미터 값이 검색 유무(1비트 오라클)로 역추적되지 않게 원천 차단한다.
 * - `compatibility`·`activity` 필터: 기존 인스펙터와 노드 배지(`실가동 ON`/`대기 OFF`·규칙 호환성)에서
 *   이미 동일하게 표시되는 비식별 메타 상태만 필터링하며, 신규 민감정보(계좌·종목·전략명·금액·수량·환경 코드)를
 *   추가 노출하지 않는다.
 */
import type {
  OntologyLayerId,
  OntologyNode,
  StrategyFilterState,
} from '../types';

export const DEFAULT_STRATEGY_FILTER_STATE: StrategyFilterState = {
  query: '',
  cluster: 'ALL',
  compatibility: 'all',
  activity: 'all',
};

/** 전략 렌즈 디렉터리 노드 목록에 계층·검색어·6계통·호환성·실행 상태 필터를 적용한다. */
export function filterStrategyNodes(
  nodes: readonly OntologyNode[],
  layerFilter: 'ALL' | OntologyLayerId,
  filter: StrategyFilterState,
  presentationMode: boolean,
): OntologyNode[] {
  const q = filter.query.trim().toLowerCase();

  return nodes.filter(node => {
    if (layerFilter !== 'ALL' && node.layer !== layerFilter) {
      return false;
    }

    const detail = node.strategyDetail;

    // 6계통 클러스터 필터
    if (filter.cluster !== 'ALL') {
      if (node.clusterId !== filter.cluster) {
        return false;
      }
    }

    // 호환성 상태 필터 (전략 멤버 또는 호환성 정보가 있는 노드 기준)
    if (filter.compatibility !== 'all') {
      const compat = detail?.compatibility;
      if (!compat) {
        return false;
      }
      if (filter.compatibility === 'demo' && !compat.closeOnlyOk) return false;
      if (filter.compatibility === 'kis-paper' && !compat.realtimeOk) return false;
      if (filter.compatibility === 'daily-only' && (compat.closeOnlyOk || compat.realtimeOk)) {
        return false;
      }
    }

    // 실행/활성 상태 필터
    if (filter.activity !== 'all') {
      const isActive = detail?.isLiveActive === true;
      if (filter.activity === 'active' && !isActive) return false;
      if (filter.activity === 'inactive' && isActive) return false;
    }

    // 검색어 필터 (프레젠테이션 모드 시 비민감 마스킹 표시 텍스트만 매칭)
    if (q) {
      const haystacks: string[] = [
        node.label,
        node.shortLabel,
        node.layer,
      ];
      if (!presentationMode) {
        haystacks.push(node.summary);
        if (detail) {
          haystacks.push(
            detail.displayId,
            detail.familyLabel,
            ...detail.indicators,
            ...detail.requiredFields,
            ...detail.universeItems,
          );
        }
      } else if (detail) {
        // 프레젠테이션 모드: 비민감 계층/지표 카테고리만 허용 (전략명·ID·종목코드 제외)
        haystacks.push(detail.familyLabel, ...detail.indicators);
      }

      const matched = haystacks.some(text => text.toLowerCase().includes(q));
      if (!matched) return false;
    }

    return true;
  });
}
