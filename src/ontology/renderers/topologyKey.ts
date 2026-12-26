import type {
  OntologyDeck,
  OntologyLink,
  OntologyNode,
  OntologyXAxisTick,
} from '../types';

/**
 * 3D 씬의 구조적 토폴로지(노드 배치·조형 유형·링크 연결·층간 분해 배수·데크/축 구성)를
 * 결정론적 문자열 시그니처로 직렬화한다.
 *
 * PM-03 불변식: 3초 실시간 폴링으로 `workbenchSlice` 객체 참조나 텔레메트리 수치·라벨만 갱신되어도
 * 구조적 토폴로지가 불변이면 동일한 키를 반환해 `rebuildTopologyAndLayout()`의 불필요한 지오메트리 재빌드를 차단한다.
 */
export function computeTopologyKey(
  nodes: readonly OntologyNode[],
  links: readonly OntologyLink[],
  decks: readonly OntologyDeck[] | undefined,
  xAxisTicks: readonly OntologyXAxisTick[] | undefined,
  explodeFactor: number,
): string {
  const safeExplode = Number.isFinite(explodeFactor) ? explodeFactor.toFixed(3) : '1.000';
  const deckPart = decks
    ? decks.map(d => `${d.id}:${d.baseY}:${d.accent}`).join(',')
    : 'default-decks';
  const tickPart = xAxisTicks
    ? xAxisTicks.map(t => `${t.x}`).join(',')
    : 'default-ticks';
  const nodePart = nodes
    .map(
      n =>
        `${n.id}|${n.layer}|${n.role}|${n.x}|${n.z}|${n.isHardGate ? 1 : 0}|${n.isLockedPlane ? 1 : 0}|${n.isInstancedMember ? 1 : 0}`,
    )
    .join(';');
  const linkPart = links
    .map(l => `${l.id}|${l.source}>${l.target}|${l.relation}|${l.isBackbone ? 1 : 0}`)
    .join(';');

  return `${safeExplode}#${deckPart}#${tickPart}#N${nodes.length}:${nodePart}#L${links.length}:${linkPart}`;
}

/** 이전/현재 토폴로지 키를 비교해 지오메트리 재빌드 필요 여부를 판별한다. */
export function hasTopologyChanged(prevKey: string | null, nextKey: string): boolean {
  return prevKey === null || prevKey !== nextKey;
}
