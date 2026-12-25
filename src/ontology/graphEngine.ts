import {
  DAY_CYCLE_PHASES,
  KINETIC_SCENARIOS,
  ONTOLOGY_DECK_MAP,
  ONTOLOGY_LINKS,
  ONTOLOGY_NODES,
} from './graphData';
import type {
  BlastRadiusResult,
  DayCyclePhase,
  FourDCalloutPin,
  KineticScenario,
  KineticScenarioId,
  KineticStage,
  LinkVisibilityTier,
  LiveTelemetrySummary,
  OntologyLayerId,
  OntologyLink,
  OntologyNode,
  OntologySatelliteNode,
  SatelliteMode,
  ShortestPathResult,
} from './types';

export const EXPLODE_MIN = 1.0;
export const EXPLODE_MAX = 2.2;

/**
 * 층간 분해 배수(`1.0x ~ 2.2x`)를 적용한 데크 Y 좌표를 계산한다.
 * L1 < L2 < L3 < L4 < L5 단조 순서와 비겹침을 항상 보장한다.
 */
export function computeExplodedY(layer: OntologyLayerId, explodeFactor: number): number {
  const clamped = Number.isFinite(explodeFactor)
    ? Math.min(EXPLODE_MAX, Math.max(EXPLODE_MIN, explodeFactor))
    : EXPLODE_MIN;
  const deck = ONTOLOGY_DECK_MAP.get(layer);
  const baseY = deck ? deck.baseY : 0;
  return Number((baseY * clamped).toFixed(4));
}

/** 노드의 3D 좌표 `(X, Y, Z)`를 반환한다. 데크 바닥보다 살짝 띄워 수직 테더가 읽히게 한다. */
export function computeNodePosition(
  node: OntologyNode,
  explodeFactor: number,
): [number, number, number] {
  const deckY = computeExplodedY(node.layer, explodeFactor);
  const pedestalLift = node.role === 'plane' ? 0.34 : node.isHardGate ? 0.78 : 0.72;
  return [node.x, Number((deckY + pedestalLift).toFixed(4)), node.z];
}

export interface LinkFocusContext {
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  activeLinkIds: ReadonlySet<string>;
}

/**
 * 3단계 Focus + Context 링크 가시성 등급을 계산한다.
 * - `active`: 4D 활성 링크 / 최단 경로 / 선택·호버 1홉 인과 링크
 * - `backbone`: 포커스가 없을 때 기본 척추 링크
 * - `context`: 비핵심 배경 맥락 링크(5~7% 저투명도)
 */
export function computeLinkVisibilityTier(
  link: OntologyLink,
  ctx: LinkFocusContext,
): LinkVisibilityTier {
  if (ctx.activeLinkIds.has(link.id)) {
    return 'active';
  }
  const focusId = ctx.hoveredNodeId ?? ctx.selectedNodeId;
  if (focusId !== null) {
    if (link.source === focusId || link.target === focusId) {
      return 'active';
    }
    return 'context';
  }
  if (ctx.activeLinkIds.size > 0) {
    return 'context';
  }
  return link.isBackbone ? 'backbone' : 'context';
}

/** 방향 쌍(`[source, target]`) 목록을 실존 `OntologyLink.id` 집합으로 매핑한다. */
export function resolveEdgePairIds(
  pairs: readonly [string, string][],
  links: readonly OntologyLink[] = ONTOLOGY_LINKS,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const [a, b] of pairs) {
    const match = links.find(
      link =>
        (link.source === a && link.target === b) ||
        (link.source === b && link.target === a),
    );
    if (match && !seen.has(match.id)) {
      seen.add(match.id);
      result.push(match.id);
    }
  }
  return result;
}

/**
 * 자유 노드 실시간 영향 반경(Blast Radius)을 BFS로 계산한다.
 * Hard Gate 노드에 도달하면 방어막이 파급을 차단·흡수해 그 너머로 확산하지 않는다.
 */
export function computeBlastRadius(
  originId: string,
  nodes: readonly OntologyNode[] = ONTOLOGY_NODES,
  links: readonly OntologyLink[] = ONTOLOGY_LINKS,
  maxDepth = 3,
): BlastRadiusResult {
  const safeDepth = Number.isFinite(maxDepth) ? Math.floor(maxDepth) : 3;
  const depthLimit = Math.max(1, Math.min(5, safeDepth));
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  if (!nodeMap.has(originId)) {
    return {
      originId,
      maxDepth: depthLimit,
      hopByNodeId: {},
      affectedNodeIds: [],
      activeLinkIds: [],
      interceptedGateIds: [],
      callouts: [],
    };
  }

  const hopByNodeId: Record<string, number> = { [originId]: 0 };
  const activeLinkIds = new Set<string>();
  const interceptedGateIds = new Set<string>();
  const queue: Array<{ id: string; depth: number }> = [{ id: originId, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= depthLimit) continue;

    const currentNode = nodeMap.get(current.id);
    // Hard Gate가 출발점이 아닌 상태에서 파급을 흡수하면 더 이상 하류로 번지지 않는다.
    if (current.depth > 0 && currentNode?.isHardGate) {
      interceptedGateIds.add(current.id);
      continue;
    }

    for (const link of links) {
      let nextId: string | null = null;
      if (link.source === current.id) {
        nextId = link.target;
      } else if (link.target === current.id && (link.relation === '게이트 차단' || link.relation === '복구·대사')) {
        nextId = link.source;
      }
      if (!nextId || !nodeMap.has(nextId)) continue;

      const nextDepth = current.depth + 1;
      const existing = hopByNodeId[nextId];
      if (existing === undefined || nextDepth < existing) {
        hopByNodeId[nextId] = nextDepth;
        activeLinkIds.add(link.id);
        const nextNode = nodeMap.get(nextId);
        if (nextNode?.isHardGate) {
          interceptedGateIds.add(nextId);
        } else {
          queue.push({ id: nextId, depth: nextDepth });
        }
      } else if (existing === nextDepth) {
        activeLinkIds.add(link.id);
      }
    }
  }

  const affectedNodeIds = Object.keys(hopByNodeId).sort(
    (a, b) => hopByNodeId[a] - hopByNodeId[b],
  );

  const callouts: FourDCalloutPin[] = [];
  const originNode = nodeMap.get(originId);
  if (originNode) {
    callouts.push({
      id: `blast-origin-${originId}`,
      nodeId: originId,
      badge: '진원지',
      title: originNode.shortLabel,
      tone: 'danger',
    });
  }
  const firstHop = affectedNodeIds.find(id => hopByNodeId[id] === 1 && !interceptedGateIds.has(id));
  if (firstHop) {
    const hopNode = nodeMap.get(firstHop);
    if (hopNode) {
      callouts.push({
        id: `blast-hop1-${firstHop}`,
        nodeId: firstHop,
        badge: '1홉 확산',
        title: hopNode.shortLabel,
        tone: 'warning',
      });
    }
  }
  for (const gateId of interceptedGateIds) {
    const gateNode = nodeMap.get(gateId);
    if (gateNode && callouts.length < 4) {
      callouts.push({
        id: `blast-gate-${gateId}`,
        nodeId: gateId,
        badge: '게이트 차단',
        title: gateNode.shortLabel,
        tone: 'shield',
      });
    }
  }

  return {
    originId,
    maxDepth: depthLimit,
    hopByNodeId,
    affectedNodeIds,
    activeLinkIds: [...activeLinkIds],
    interceptedGateIds: [...interceptedGateIds],
    callouts,
  };
}

/** 두 노드 간 최단 의존·방어 경로(무방향 BFS)를 계산한다. */
export function computeShortestPath(
  fromId: string,
  toId: string,
  nodes: readonly OntologyNode[] = ONTOLOGY_NODES,
  links: readonly OntologyLink[] = ONTOLOGY_LINKS,
): ShortestPathResult {
  const nodeSet = new Set(nodes.map(n => n.id));
  if (!nodeSet.has(fromId) || !nodeSet.has(toId)) {
    return { fromId, toId, found: false, nodeIds: [], linkIds: [], hops: 0 };
  }
  if (fromId === toId) {
    return { fromId, toId, found: true, nodeIds: [fromId], linkIds: [], hops: 0 };
  }

  const adj = new Map<string, Array<{ next: string; linkId: string }>>();
  for (const link of links) {
    if (!adj.has(link.source)) adj.set(link.source, []);
    if (!adj.has(link.target)) adj.set(link.target, []);
    adj.get(link.source)!.push({ next: link.target, linkId: link.id });
    adj.get(link.target)!.push({ next: link.source, linkId: link.id });
  }

  const visited = new Set<string>([fromId]);
  const parent = new Map<string, { prev: string; linkId: string }>();
  const queue: string[] = [fromId];

  let found = false;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === toId) {
      found = true;
      break;
    }
    for (const edge of adj.get(cur) ?? []) {
      if (!visited.has(edge.next)) {
        visited.add(edge.next);
        parent.set(edge.next, { prev: cur, linkId: edge.linkId });
        queue.push(edge.next);
      }
    }
  }

  if (!found) {
    return { fromId, toId, found: false, nodeIds: [], linkIds: [], hops: 0 };
  }

  const nodeIds: string[] = [];
  const linkIds: string[] = [];
  let cursor: string | undefined = toId;
  while (cursor) {
    nodeIds.push(cursor);
    const p = parent.get(cursor);
    if (!p) break;
    linkIds.push(p.linkId);
    cursor = p.prev;
  }
  nodeIds.reverse();
  linkIds.reverse();

  return {
    fromId,
    toId,
    found: true,
    nodeIds,
    linkIds,
    hops: linkIds.length,
  };
}

/** 하루 장 운영 타임라인 진행률(`0..100`)에서 활성 단계를 계산한다. */
export function resolveDayCycleState(progress: number): {
  phase: DayCyclePhase;
  phaseIndex: number;
  activeLinkIds: string[];
} {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(progress) ? progress : 0));
  let idx = DAY_CYCLE_PHASES.findIndex(p => clamped >= p.startPct && clamped < p.endPct);
  if (idx === -1) {
    idx = DAY_CYCLE_PHASES.length - 1;
  }
  const phase = DAY_CYCLE_PHASES[idx];
  return {
    phase,
    phaseIndex: idx,
    activeLinkIds: resolveEdgePairIds(phase.activeEdgePairs),
  };
}

/** 4종 Kinetic 장애·리스크 파급 시나리오의 현재 단계(`0..3`)를 계산한다. */
export function resolveKineticState(
  scenarioId: KineticScenarioId,
  progress: number,
): {
  scenario: KineticScenario;
  stage: KineticStage;
  stageIndex: 0 | 1 | 2 | 3;
  activeLinkIds: string[];
} {
  const scenario = KINETIC_SCENARIOS.find(s => s.id === scenarioId) ?? KINETIC_SCENARIOS[0];
  const clamped = Math.max(0, Math.min(100, Number.isFinite(progress) ? progress : 0));
  const stageIndex = Math.min(3, Math.floor((clamped / 100) * 4)) as 0 | 1 | 2 | 3;
  const stage = scenario.stages[stageIndex];
  return {
    scenario,
    stage,
    stageIndex,
    activeLinkIds: resolveEdgePairIds(stage.activeEdgePairs),
  };
}

/**
 * 선택된 노드의 3D 궤도 위성(`실시간 개체 위성` 또는 `아키텍처 모듈 위성`)을 생성한다.
 */
export function buildSatellitesForNode(
  node: OntologyNode | null,
  mode: SatelliteMode,
  telemetry: LiveTelemetrySummary,
): OntologySatelliteNode[] {
  if (!node) return [];

  if (mode === 'architecture') {
    const mods = node.architectureModules;
    const count = Math.max(1, mods.length);
    return mods.map((mod, idx) => ({
      id: `sat-arch-${node.id}-${mod.id}`,
      parentId: node.id,
      mode: 'architecture',
      label: mod.label,
      sublabel: mod.modulePath,
      detail: mod.invariant,
      tone: mod.tone,
      orbitAngle: (idx / count) * Math.PI * 2 + Math.PI / 6,
      orbitRadius: 1.95,
      orbitHeightOffset: 0.45 + (idx % 2) * 0.25,
    }));
  }

  const liveItems = telemetry.liveSatellitesByNodeId[node.id] ?? [];
  if (liveItems.length === 0) {
    return [
      {
        id: `sat-live-empty-${node.id}`,
        parentId: node.id,
        mode: 'live',
        label: '실시간 관측 대기',
        sublabel: '읽기 전용 스냅샷',
        detail: '현재 환경에서 활성 하위 개체가 없거나 초기 관측 대기 상태입니다.',
        tone: 'healthy',
        orbitAngle: Math.PI / 4,
        orbitRadius: 1.85,
        orbitHeightOffset: 0.5,
      },
    ];
  }

  const count = liveItems.length;
  return liveItems.map((item, idx) => ({
    id: `sat-live-${node.id}-${item.id}`,
    parentId: node.id,
    mode: 'live',
    label: item.label,
    sublabel: item.sublabel,
    detail: item.detail,
    tone: item.tone,
    orbitAngle: (idx / count) * Math.PI * 2,
    orbitRadius: count > 5 ? 2.25 : 1.95,
    orbitHeightOffset: 0.42 + (idx % 3) * 0.22,
  }));
}
