/**
 * `/ontology?lens=dashboard` 5층 대시보드 총괄 관제 그래프 빌더 & 4D 시나리오 해석기.
 *
 * - 비활성 렌즈(`lens !== 'dashboard'`)에서는 `buildDashboardLensGraphIfActive()`가 즉시 `null`을 반환해
 *   기존 `system`·`strategy`·`paper` 렌즈 성능 및 `computeTopologyKey` 안정성에 0 영향을 보장한다.
 * - PM-03 불변식: `STATIC_DASHBOARD_NODES`·`STATIC_DASHBOARD_LINKS`는 정적 불변 참조를 유지하고
 *   `topologyKey`가 3초 폴링에서 변하지 않도록 보장해 불필요한 3D 지오메트리 재빌드를 차단한다.
 * - 오프라인 Fail-Closed: `diagnosis.offline === true`일 때 모든 3D/2D 노드 오버레이 배지를
 *   `'확인 대기 (오프라인)'`으로 통일한다(`'정상'`/`'열림'`/`'비어 있음'` 잔존 0건).
 */
import { resolveEdgePairIds } from '../graphEngine';
import { formatOntologyCount, type OntologyWorkbenchSlice } from '../liveAdapter';
import { computeTopologyKey } from '../renderers/topologyKey';
import type {
  DashboardFourDMode,
  DashboardLensGraph,
  DashboardScenario,
  DashboardScenarioId,
  DashboardScenarioStage,
  FourDCalloutPin,
  LiveAuxiliaryData,
  LiveHealthTone,
  LiveNodeOverlay,
  OntologyLens,
  OntologyLink,
  OntologyNode,
} from '../types';
import {
  DASHBOARD_LENS_DECKS,
  DASHBOARD_LENS_LINKS,
  DASHBOARD_LENS_NODES,
  DASHBOARD_LENS_X_AXIS_TICKS,
  DASHBOARD_SCENARIOS,
} from './dashboardCatalog';
import { deriveDashboardLiveDiagnosis, OFFLINE_PENDING_LABEL } from './dashboardDiagnostics';

export interface BuildDashboardLensOptions {
  selectedNodeId: string | null;
  presentationMode: boolean;
}

const STATIC_DASHBOARD_NODES: OntologyNode[] = [...DASHBOARD_LENS_NODES];
const STATIC_DASHBOARD_LINKS: OntologyLink[] = [...DASHBOARD_LENS_LINKS];
const STATIC_DASHBOARD_TOPOLOGY_KEY = computeTopologyKey(
  STATIC_DASHBOARD_NODES,
  STATIC_DASHBOARD_LINKS,
  DASHBOARD_LENS_DECKS,
  DASHBOARD_LENS_X_AXIS_TICKS,
  1.0,
);

/** 4종 4D 가상 운용·방어 시나리오의 현재 단계·활성 노드·실존 링크 ID·콜아웃을 계산한다. */
export function resolveDashboardScenarioState(
  scenarioId: DashboardScenarioId,
  stageIndex: number,
): {
  scenario: DashboardScenario;
  stage: DashboardScenarioStage;
  stageIndex: 0 | 1 | 2 | 3;
  activeNodeIds: string[];
  activeLinkIds: string[];
  wavefrontNodeIds: string[];
  shieldGateIds: string[];
  callouts: FourDCalloutPin[];
} {
  const scenario = DASHBOARD_SCENARIOS.find(s => s.id === scenarioId) ?? DASHBOARD_SCENARIOS[0];
  const clamped = Math.max(0, Math.min(3, Math.floor(Number.isFinite(stageIndex) ? stageIndex : 0))) as
    | 0
    | 1
    | 2
    | 3;
  const stage = scenario.stages[clamped];
  const activeLinkIds = resolveEdgePairIds(
    stage.activeEdgePairs as [string, string][],
    STATIC_DASHBOARD_LINKS,
  );
  return {
    scenario,
    stage,
    stageIndex: clamped,
    activeNodeIds: [...stage.activeNodeIds],
    activeLinkIds,
    wavefrontNodeIds: [...stage.wavefrontNodeIds],
    shieldGateIds: [...stage.shieldGateIds],
    callouts: [...stage.callouts],
  };
}

/** 대시보드 총괄 관제 렌즈 5층 그래프·실시간 노드 오버레이·진단 모델을 생성한다. */
export function buildDashboardLensGraph(
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  options: BuildDashboardLensOptions,
): DashboardLensGraph {
  const { presentationMode } = options;
  const diagnosis = deriveDashboardLiveDiagnosis(slice, aux, presentationMode);

  const stageById = new Map(diagnosis.timelineStages.map(s => [s.id, s]));
  const shieldById = new Map(diagnosis.shields.map(s => [s.id, s]));

  const nodeOverlays: Record<string, LiveNodeOverlay> = {};

  if (diagnosis.offline) {
    // 오프라인 Fail-Closed: 전 3D/2D 노드 배지·지표를 '확인 대기 (오프라인)'으로 통일
    for (const node of STATIC_DASHBOARD_NODES) {
      nodeOverlays[node.id] = {
        nodeId: node.id,
        tone: 'warning',
        statusBadge: OFFLINE_PENDING_LABEL,
        pulseIntensity: 0.35,
        shieldFlare: false,
        metrics: [
          { label: '서버 상태', value: OFFLINE_PENDING_LABEL, tone: 'warning' },
          { label: '안내', value: '로컬 서버 복구 후 자동 갱신됩니다' },
        ],
      };
    }
    return {
      decks: DASHBOARD_LENS_DECKS,
      xAxisTicks: DASHBOARD_LENS_X_AXIS_TICKS,
      nodes: STATIC_DASHBOARD_NODES,
      links: STATIC_DASHBOARD_LINKS,
      nodeOverlays,
      diagnosis,
      scenarios: DASHBOARD_SCENARIOS,
      topologyKey: STATIC_DASHBOARD_TOPOLOGY_KEY,
    };
  }

  const sPreopen = stageById.get('preopen-arm')!;
  const sOpen = stageById.get('open-eval')!;
  const sIntraday = stageById.get('intraday-gates')!;
  const sClose = stageById.get('close-reconcile')!;
  const sBackup = stageById.get('online-backup')!;
  const sAlpha = stageById.get('alpha-scoring')!;

  const shKill = shieldById.get('kill-switch')!;
  const shBuyHalt = shieldById.get('execution-buy-halt')!;
  const shProt = shieldById.get('protective-only-latch')!;
  const shForeign = shieldById.get('foreign-order-block')!;
  const shWsRest = shieldById.get('ws-rest-reconcile')!;

  nodeOverlays['db-ws-rest-feed'] = {
    nodeId: 'db-ws-rest-feed',
    tone: shWsRest.tone,
    statusBadge: diagnosis.wsModeLabel,
    pulseIntensity: shWsRest.status === 'locked' ? 0.95 : shWsRest.status === 'open' ? 0.7 : 0.35,
    shieldFlare: shWsRest.status === 'locked',
    metrics: [
      { label: '소켓 모드', value: diagnosis.wsModeLabel, tone: shWsRest.tone },
      { label: '방어막 판정', value: shWsRest.statusBadge, tone: shWsRest.tone },
    ],
  };

  nodeOverlays['db-online-backup'] = {
    nodeId: 'db-online-backup',
    tone: sBackup.tone,
    statusBadge: sBackup.statusLabel,
    pulseIntensity: sBackup.status === 'active' ? 0.65 : 0.3,
    shieldFlare: false,
    metrics: [
      { label: '예정 시각', value: '평일 16:10 KST (장 마감 대조 후)' },
      { label: '단계 상태', value: sBackup.statusLabel, tone: sBackup.tone },
    ],
  };

  nodeOverlays['db-alpha-scoring'] = {
    nodeId: 'db-alpha-scoring',
    tone: sAlpha.tone,
    statusBadge: sAlpha.statusLabel,
    pulseIntensity: sAlpha.status === 'done' ? 0.6 : 0.3,
    shieldFlare: false,
    metrics: [
      { label: '실행 경계', value: 'Shadow 전용 (자동 주문 0건)', tone: 'locked' },
      { label: '단계 상태', value: sAlpha.statusLabel, tone: sAlpha.tone },
    ],
  };

  nodeOverlays['db-stage-preopen-arm'] = {
    nodeId: 'db-stage-preopen-arm',
    tone: sPreopen.tone,
    statusBadge: sPreopen.statusLabel,
    pulseIntensity: sPreopen.status === 'active' ? 0.75 : 0.35,
    shieldFlare: false,
    metrics: [
      { label: '가동 상태', value: diagnosis.armStatusLabel },
      { label: '실행 모드', value: diagnosis.executionModeLabel },
    ],
  };

  nodeOverlays['db-stage-open-eval'] = {
    nodeId: 'db-stage-open-eval',
    tone: sOpen.tone,
    statusBadge: sOpen.statusLabel,
    pulseIntensity: sOpen.status === 'active' ? 0.75 : 0.35,
    shieldFlare: false,
    metrics: [
      { label: '운용 단계', value: diagnosis.phaseLabel },
      { label: '단계 번역', value: diagnosis.phasePlainBadge, tone: diagnosis.phasePlainTone },
    ],
  };

  nodeOverlays['db-stage-intraday-order'] = {
    nodeId: 'db-stage-intraday-order',
    tone: sIntraday.tone,
    statusBadge: diagnosis.newBuyStatusLabel,
    pulseIntensity: sIntraday.status === 'blocked' ? 0.95 : diagnosis.newBuyAllowedNow ? 0.85 : 0.4,
    shieldFlare: sIntraday.status === 'blocked',
    metrics: [
      { label: '신규 매수 판정', value: diagnosis.newBuyStatusLabel, tone: diagnosis.newBuyStatusTone },
      { label: '방어막 잠금', value: diagnosis.hudShieldBadge, tone: diagnosis.hudShieldTone },
    ],
  };

  nodeOverlays['db-stage-close-reconcile'] = {
    nodeId: 'db-stage-close-reconcile',
    tone: sClose.tone,
    statusBadge: sClose.statusLabel,
    pulseIntensity: sClose.status === 'active' ? 0.7 : 0.35,
    shieldFlare: false,
    metrics: [
      { label: '예정 시각', value: '평일 15:30 KST' },
      { label: 'KIS 미확정 주문', value: diagnosis.kisAccount.unresolvedOrdersDisplay },
    ],
  };

  const shieldPairs: readonly [string, typeof shKill][] = [
    ['db-shield-kill-switch', shKill],
    ['db-shield-buy-halt', shBuyHalt],
    ['db-shield-protective-only', shProt],
    ['db-shield-foreign-order', shForeign],
    ['db-shield-ws-rest', shWsRest],
  ];

  for (const [nodeId, sh] of shieldPairs) {
    nodeOverlays[nodeId] = {
      nodeId,
      tone: sh.tone,
      statusBadge: sh.statusBadge,
      pulseIntensity: sh.status === 'locked' ? 1.0 : sh.status === 'open' ? 0.55 : 0.35,
      shieldFlare: sh.status === 'locked',
      metrics: [
        { label: '방어막 상태', value: sh.statusBadge, tone: sh.tone },
        { label: '대상 플래그', value: sh.codeName },
        { label: '조치 안내', value: sh.resolutionGuide },
      ],
    };
  }

  nodeOverlays['db-account-kis'] = {
    nodeId: 'db-account-kis',
    tone: diagnosis.kisAccount.tone,
    statusBadge: diagnosis.kisAccount.statusBadge,
    pulseIntensity: diagnosis.kisAccount.accountState === 'failed' ? 0.9 : 0.5,
    shieldFlare: diagnosis.kisAccount.accountState === 'failed',
    metrics: [
      { label: '관측 누적 수익률', value: diagnosis.kisAccount.totalReturnPctDisplay },
      { label: '당일 손익', value: diagnosis.kisAccount.dailyPnlDisplay },
      { label: '미체결 / 불명', value: `${diagnosis.kisAccount.pendingOrdersDisplay} / ${diagnosis.kisAccount.unresolvedOrdersDisplay}` },
      { label: '분리 원칙', value: diagnosis.kisAccount.freshnessNote },
    ],
  };

  nodeOverlays['db-order-ledger'] = {
    nodeId: 'db-order-ledger',
    tone: shBuyHalt.status === 'locked' ? 'alert' : 'healthy',
    statusBadge:
      aux.ledger.status === 'error'
        ? '원장 조회 실패'
        : aux.ledger.status === 'idle'
          ? '원장 확인 대기'
          : `원장 ${formatOntologyCount(aux.ledger.total, '건', presentationMode)}`,
    pulseIntensity: shBuyHalt.status === 'locked' ? 0.95 : 0.4,
    shieldFlare: shBuyHalt.status === 'locked',
    metrics: [
      { label: '미체결 (KIS)', value: diagnosis.kisAccount.pendingOrdersDisplay },
      { label: '불명·전송 중', value: diagnosis.kisAccount.unresolvedOrdersDisplay, tone: shBuyHalt.status === 'locked' ? 'alert' : 'healthy' },
      {
        label: '앱 원장 체결/접수',
        value:
          aux.ledger.status === 'ready'
            ? presentationMode
              ? '•• / ••건'
              : `${aux.ledger.filled} / ${aux.ledger.accepted}건`
            : aux.ledger.status === 'error'
              ? '원장 조회 실패'
              : '확인 대기',
      },
    ],
  };

  nodeOverlays['db-account-demo'] = {
    nodeId: 'db-account-demo',
    tone: diagnosis.demoAccount.tone,
    statusBadge: diagnosis.demoAccount.statusBadge,
    pulseIntensity: 0.4,
    shieldFlare: false,
    metrics: [
      { label: '총 평가자산 (DEMO)', value: diagnosis.demoAccount.equityDisplay },
      { label: '평가손익 (DEMO)', value: diagnosis.demoAccount.pnlDisplay },
      { label: '미체결 / 보유', value: `${diagnosis.demoAccount.pendingOrdersDisplay} / ${diagnosis.demoAccount.holdingsCountDisplay}` },
      { label: 'DEMO 전략', value: diagnosis.demoAccount.activeStrategiesDisplay },
    ],
  };

  nodeOverlays['db-alert-compressor'] = {
    nodeId: 'db-alert-compressor',
    tone: diagnosis.alertSummaryTone,
    statusBadge: diagnosis.alertSummaryBadge,
    pulseIntensity: diagnosis.alertCards.length > 0 ? 0.9 : 0.35,
    shieldFlare: diagnosis.alertCards.some(c => c.level === 'error'),
    metrics: [
      { label: '압축 현황', value: diagnosis.alertSummaryBadge, tone: diagnosis.alertSummaryTone },
      { label: '알림 채널', value: diagnosis.alertingChannelNote },
    ],
  };

  nodeOverlays['db-command-hub'] = {
    nodeId: 'db-command-hub',
    tone: diagnosis.headlineTone,
    statusBadge: diagnosis.phasePlainBadge,
    pulseIntensity: 0.6,
    shieldFlare: diagnosis.lockedShieldCount > 0,
    metrics: [
      { label: '현재 단계 번역', value: diagnosis.phasePlainBadge, tone: diagnosis.phasePlainTone },
      { label: '5중 방어막', value: diagnosis.hudShieldBadge, tone: diagnosis.hudShieldTone },
      { label: '관제 경계', value: '100% 읽기 전용 (변이 HTTP 0건)', tone: 'locked' },
    ],
  };

  nodeOverlays['db-plane-l-lock'] = {
    nodeId: 'db-plane-l-lock',
    tone: 'locked',
    statusBadge: '실거래 0원 영구 잠금',
    pulseIntensity: 0.65,
    shieldFlare: true,
    metrics: [
      { label: '실거래(Plane L)', value: '영구 잠금 (주문 경로 0건)', tone: 'locked' },
      { label: '허용 평면', value: 'Plane A(DEMO) · Plane P(KIS 모의)' },
    ],
  };

  return {
    decks: DASHBOARD_LENS_DECKS,
    xAxisTicks: DASHBOARD_LENS_X_AXIS_TICKS,
    nodes: STATIC_DASHBOARD_NODES,
    links: STATIC_DASHBOARD_LINKS,
    nodeOverlays,
    diagnosis,
    scenarios: DASHBOARD_SCENARIOS,
    topologyKey: STATIC_DASHBOARD_TOPOLOGY_KEY,
  };
}

/** 4D 시나리오 단계 해석 결과 타입. */
export type ResolvedDashboardScenarioState = ReturnType<typeof resolveDashboardScenarioState>;

/**
 * 4D 가상 시나리오 전용 3D/2.5D/2D 노드 오버레이를 순수 생성한다 (Major 3).
 * - 실계좌 잠금(`diagnosis.shields` / live `nodeOverlays`)을 일절 참조하지 않아
 *   가상 시나리오 재생 중 실계좌 래치 변경이 3D/2.5D 쉴드 점등(`shieldFlare`)에 누수되지 않는다.
 */
export function buildDashboardScenarioOverlays(
  scenarioState: ResolvedDashboardScenarioState,
): Record<string, LiveNodeOverlay> {
  const activeSet = new Set(scenarioState.activeNodeIds);
  const waveSet = new Set(scenarioState.wavefrontNodeIds);
  const shieldSet = new Set(scenarioState.shieldGateIds);
  const isNormalCycle = scenarioState.scenario.id === 'normal-day-cycle';

  const overlays: Record<string, LiveNodeOverlay> = {};
  for (const node of STATIC_DASHBOARD_NODES) {
    const isShield = shieldSet.has(node.id);
    const isWave = waveSet.has(node.id);
    const isActive = activeSet.has(node.id);

    let tone: LiveHealthTone = 'healthy';
    let statusBadge = '가상 대기';
    let pulseIntensity = 0.2;

    if (isShield) {
      tone = 'locked';
      statusBadge = '가상 쉴드 발동';
      pulseIntensity = 1.0;
    } else if (isWave) {
      tone = isNormalCycle ? 'active' : 'alert';
      statusBadge = scenarioState.stage.stepLabel;
      pulseIntensity = 0.85;
    } else if (isActive) {
      tone = 'active';
      statusBadge = isNormalCycle ? '정상 점검 통과' : scenarioState.stage.stepLabel;
      pulseIntensity = 0.65;
    }

    overlays[node.id] = {
      nodeId: node.id,
      tone,
      statusBadge,
      pulseIntensity,
      shieldFlare: isShield,
      metrics: [
        { label: '시뮬레이션 모드', value: '가상 시나리오 (실계좌 분리)', tone: 'locked' },
        { label: '단계', value: `${scenarioState.scenario.shortTitle} · ${scenarioState.stage.stepLabel}` },
      ],
    };
  }
  return overlays;
}

/** 2D/3D/2.5D 대시보드 캔버스 강조 집합 및 오버레이 계산 결과. */
export interface ResolvedDashboardCanvasState {
  activeNodeIds: Set<string>;
  activeLinkIds: Set<string>;
  wavefrontNodeIds: Set<string>;
  shieldGateIds: Set<string>;
  callouts: FourDCalloutPin[];
  canvasNodeOverlays: Record<string, LiveNodeOverlay>;
}

/**
 * 대시보드 총괄 관제 3D/2.5D/2D 캔버스 강조 집합과 `nodeOverlays`를 순수 계산한다 (Major 3).
 * - `fourDMode === 'scenario'`: 실계좌 잠금(`diagnosis.shields`)을 전혀 합산하지 않고
 *   선택된 가상 시나리오 단계의 `shieldGateIds` 및 순수 가상 `nodeOverlays`만으로 완전 격리한다.
 * - `fourDMode === 'live'`: 실계좌 진단 `shields` 및 live `nodeOverlays`를 그대로 반영한다.
 */
export function resolveDashboardCanvasState(params: {
  graph: DashboardLensGraph | null;
  fourDMode: DashboardFourDMode;
  scenarioState: ResolvedDashboardScenarioState;
  selectedNodeId: string | null;
}): ResolvedDashboardCanvasState {
  const { graph, fourDMode, scenarioState, selectedNodeId } = params;
  const nodesSet = new Set<string>();
  const linksSet = new Set<string>();
  const waveSet = new Set<string>();
  const shieldSet = new Set<string>();
  const pins: FourDCalloutPin[] = [];

  if (!graph) {
    return {
      activeNodeIds: nodesSet,
      activeLinkIds: linksSet,
      wavefrontNodeIds: waveSet,
      shieldGateIds: shieldSet,
      callouts: pins,
      canvasNodeOverlays: {},
    };
  }

  if (fourDMode === 'scenario') {
    for (const id of scenarioState.activeNodeIds) nodesSet.add(id);
    for (const id of scenarioState.activeLinkIds) linksSet.add(id);
    for (const id of scenarioState.wavefrontNodeIds) waveSet.add(id);
    for (const id of scenarioState.shieldGateIds) shieldSet.add(id);
    for (const pin of scenarioState.callouts) pins.push(pin);

    return {
      activeNodeIds: nodesSet,
      activeLinkIds: linksSet,
      wavefrontNodeIds: waveSet,
      shieldGateIds: shieldSet,
      callouts: pins,
      canvasNodeOverlays: buildDashboardScenarioOverlays(scenarioState),
    };
  }

  if (!graph.diagnosis.offline) {
    shieldSet.add('db-plane-l-lock');
    for (const sh of graph.diagnosis.shields) {
      if (sh.status === 'locked') shieldSet.add(sh.nodeId);
    }
  }

  if (selectedNodeId && graph.nodes.some(n => n.id === selectedNodeId)) {
    nodesSet.add(selectedNodeId);
    for (const link of graph.links) {
      if (link.source === selectedNodeId || link.target === selectedNodeId) {
        linksSet.add(link.id);
        nodesSet.add(link.source);
        nodesSet.add(link.target);
      }
    }
  }

  return {
    activeNodeIds: nodesSet,
    activeLinkIds: linksSet,
    wavefrontNodeIds: waveSet,
    shieldGateIds: shieldSet,
    callouts: pins,
    canvasNodeOverlays: graph.nodeOverlays,
  };
}

/**
 * 비활성 렌즈(`lens !== 'dashboard'`)에서는 즉시 `null`을 반환해
 * 기존 `system`·`strategy`·`paper` 렌즈의 CPU·메모리·토폴로지 안정성에 0 영향을 보장한다.
 */
export function buildDashboardLensGraphIfActive(
  lens: OntologyLens,
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  options: BuildDashboardLensOptions,
): DashboardLensGraph | null {
  if (lens !== 'dashboard') return null;
  return buildDashboardLensGraph(slice, aux, options);
}
