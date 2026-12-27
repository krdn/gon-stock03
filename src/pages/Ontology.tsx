import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  Box,
  Compass,
  Cpu,
  Eye,
  EyeOff,
  Layers,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Radar,
  RefreshCw,
  RotateCcw,
  Route as RouteIcon,
  Shield,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useServerNow, useWorkbench } from '../context';
import { usePageVisibility } from '../lib/usePageVisibility';
import { Fallback25DOntologyCanvas } from '../ontology/Fallback25DOntologyCanvas';
import { Micro2DCircuitView } from '../ontology/Micro2DCircuitView';
import {
  DAY_CYCLE_PHASES,
  KINETIC_SCENARIOS,
  ONTOLOGY_DECKS,
  ONTOLOGY_DECK_MAP,
  ONTOLOGY_LINKS,
  ONTOLOGY_NODES,
  ONTOLOGY_NODE_MAP,
  ONTOLOGY_X_AXIS_TICKS,
} from '../ontology/graphData';
import {
  EXPLODE_MAX,
  EXPLODE_MIN,
  buildSatellitesForNode,
  computeBlastRadius,
  computeShortestPath,
  resolveDayCycleState,
  resolveKineticState,
} from '../ontology/graphEngine';
import {
  createEmptyAuxiliaryData,
  deriveLiveTelemetry,
  fetchOntologyAuxiliaryData,
  formatOntologyCount,
  formatOntologyRatio,
} from '../ontology/liveAdapter';
import {
  DEFAULT_STRATEGY_FILTER_STATE,
  STRATEGY_LENS_DECKS,
  buildStrategyLensGraphIfActive,
  filterStrategyNodes,
} from '../ontology/strategyLensData';
import { StrategyLensFourDDeck, StrategyLensInspector } from '../ontology/StrategyLensPanels';
import {
  PAPER_LENS_DECKS,
  buildPaperLensGraphIfActive,
  resolvePaperScenarioState,
} from '../ontology/paperLensData';
import { PaperGuideFlowView } from '../ontology/paper/PaperGuideFlowView';
import { PaperLensFourDDeck, PaperLensInspector } from '../ontology/paper/PaperLensPanels';
import {
  DASHBOARD_LENS_DECKS,
  buildDashboardLensGraphIfActive,
  resolveDashboardCanvasState,
  resolveDashboardScenarioState,
} from '../ontology/dashboardLensData';
import { DashboardControlBoardView } from '../ontology/dashboard/DashboardControlBoardView';
import {
  DashboardLensFourDDeck,
  DashboardLensInspector,
} from '../ontology/dashboard/DashboardLensPanels';
import type {
  CameraMode,
  DashboardFourDMode,
  DashboardScenarioId,
  FourDCalloutPin,
  FourDMode,
  KineticScenarioId,
  LiveAuxiliaryData,
  OntologyLayerId,
  OntologyLens,
  OntologyLodMode,
  PaperFourDMode,
  PaperScenarioId,
  RenderQuality,
  SatelliteMode,
  StrategyActivityFilter,
  StrategyClusterId,
  StrategyCompatibilityFilter,
  StrategyFilterState,
  StrategyFourDMode,
} from '../ontology/types';
import './Ontology.css';

// Three.js WebGL 캔버스는 지연 로딩해 메인 번들 및 초기 페이지 청크의 three 포함량을 0바이트로 유지한다.
const ThreeOntologyCanvas = lazy(() => import('../ontology/ThreeOntologyCanvas'));

function detectReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function detectInitialQuality(): RenderQuality {
  if (typeof window === 'undefined') return 'standard';
  if (detectReducedMotion()) return 'standard';
  return window.innerWidth >= 768 ? 'high' : 'standard';
}

function parseLensParam(param: string | null): OntologyLens {
  if (param === 'strategy') return 'strategy';
  if (param === 'paper') return 'paper';
  if (param === 'dashboard') return 'dashboard';
  return 'system';
}

function is2DDefaultLens(lens: OntologyLens): boolean {
  return lens === 'paper' || lens === 'dashboard';
}

/**
 * Minor 1: `lens === 'dashboard'` 활성 시에만 `ClockContext`(1초 주기)를 구독해
 * 비-대시보드 렌즈(`system`·`strategy`·`paper`)의 매초 재렌더 및 메모 무효화를 차단한다.
 */
function DashboardClockSubscriber({ onServerNow }: { onServerNow: (now: number) => void }) {
  const serverNow = useServerNow();
  useEffect(() => {
    onServerNow(serverNow);
  }, [serverNow, onServerNow]);
  return null;
}

export default function Ontology() {
  const workbench = useWorkbench();
  const visible = usePageVisibility();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const lensParam = searchParams.get('lens');
  const prevLensParamRef = useRef<string | null>(lensParam);

  const [aux, setAux] = useState<LiveAuxiliaryData>(() => createEmptyAuxiliaryData());
  const [auxRefreshing, setAuxRefreshing] = useState(false);

  // 렌즈 상태 ('system' 기본값 유지 · ?lens=strategy / ?lens=paper 초기 진입 지원, URL 역동기화 없음)
  const [lens, setLens] = useState<OntologyLens>(() => parseLensParam(lensParam));
  const [expandedClusters, setExpandedClusters] = useState<Set<StrategyClusterId>>(() => new Set());
  const [strategyFourDMode, setStrategyFourDMode] = useState<StrategyFourDMode>('live');
  const [strategyTimelineIdx, setStrategyTimelineIdx] = useState<number>(4);

  // 모의매매 사용법 렌즈 4D 가상 상황 상태
  const [paperFourDMode, setPaperFourDMode] = useState<PaperFourDMode>('live');
  const [paperScenarioId, setPaperScenarioId] = useState<PaperScenarioId>('autopilot-first-buy');
  const [paperStageIdx, setPaperStageIdx] = useState<0 | 1 | 2 | 3>(0);

  // 대시보드 총괄 관제 렌즈 4D 가상 운용·방어 시나리오 상태 및 대시보드 전용 서버 시계 스냅샷(Minor 1)
  const [dashboardFourDMode, setDashboardFourDMode] = useState<DashboardFourDMode>('live');
  const [dashboardScenarioId, setDashboardScenarioId] = useState<DashboardScenarioId>('normal-day-cycle');
  const [dashboardStageIdx, setDashboardStageIdx] = useState<0 | 1 | 2 | 3>(0);
  const [dashboardServerNow, setDashboardServerNow] = useState<number>(NaN);
  const handleDashboardServerNow = useCallback((now: number) => {
    setDashboardServerNow(prev => (Object.is(prev, now) ? prev : now));
  }, []);

  // HUD 제어 상태 (paper·dashboard 진입 시 2D 기본 오픈 · system/strategy는 기존 3D 유지)
  const [presentationMode, setPresentationMode] = useState(false);
  const [cameraMode, setCameraMode] = useState<CameraMode>('perspective');
  const [explodeFactor, setExplodeFactor] = useState(1.0);
  const [lod2dMode, setLod2dMode] = useState<boolean>(() => is2DDefaultLens(parseLensParam(lensParam)));
  const [quality, setQuality] = useState<RenderQuality>(() => detectInitialQuality());
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => detectReducedMotion());
  const [resetToken, setResetToken] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const fullscreenBtnRef = useRef<HTMLButtonElement>(null);

  // 선택·탐색·위성·전략 스튜디오 필터 상태
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [layerFilter, setLayerFilter] = useState<'ALL' | OntologyLayerId>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [strategyClusterFilter, setStrategyClusterFilter] = useState<'ALL' | StrategyClusterId>('ALL');
  const [strategyCompatFilter, setStrategyCompatFilter] = useState<StrategyCompatibilityFilter>('all');
  const [strategyActivityFilter, setStrategyActivityFilter] = useState<StrategyActivityFilter>('all');
  const [satelliteMode, setSatelliteMode] = useState<SatelliteMode>('live');

  // 4D 모드 상태 (실시간 3D / 하루 장 타임라인 / 장애 파급 / 자유 Blast / 최단 경로)
  const [fourDMode, setFourDMode] = useState<FourDMode>('off');
  const [playing, setPlaying] = useState(false);
  const [dayProgress, setDayProgress] = useState(45);
  const [kineticScenarioId, setKineticScenarioId] = useState<KineticScenarioId>('unknown-order-halt');
  const [kineticProgress, setKineticProgress] = useState(55);
  const [blastOriginId, setBlastOriginId] = useState<string>('order-state-machine');
  const [blastDepth, setBlastDepth] = useState<number>(3);
  const [pathFromId, setPathFromId] = useState<string>('easy-strategies');
  const [pathToId, setPathToId] = useState<string>('gate-plane-l-lock');

  // 시스템 reduced-motion 변경 구독
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => {
      setReducedMotion(mq.matches);
      if (mq.matches) setQuality('standard');
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // 전체화면 브리핑 Escape 키 종료 + 포커스 복귀
  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFullscreen(false);
        window.requestAnimationFrame(() => fullscreenBtnRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

  // 마운트·가시 상태 한정 읽기 전용 보조 조회 (20초 주기, 최신 AbortController 단일화)
  const mountedRef = useRef(true);
  const auxAbortRef = useRef<AbortController | null>(null);
  const auxReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      auxAbortRef.current?.abort();
      auxAbortRef.current = null;
    };
  }, []);

  const loadAux = useCallback(async () => {
    auxAbortRef.current?.abort();
    const controller = new AbortController();
    auxAbortRef.current = controller;
    const reqId = ++auxReqSeqRef.current;

    setAuxRefreshing(true);
    try {
      const next = await fetchOntologyAuxiliaryData(controller.signal, lens);
      if (mountedRef.current && !controller.signal.aborted && auxReqSeqRef.current === reqId) {
        setAux(prev =>
          lens === 'paper' || lens === 'dashboard'
            ? { ...next, aiAlpha: prev.aiAlpha, forwardPaper: prev.forwardPaper }
            : next,
        );
      }
    } finally {
      if (auxAbortRef.current === controller) {
        auxAbortRef.current = null;
      }
      if (mountedRef.current && auxReqSeqRef.current === reqId) {
        setAuxRefreshing(false);
      }
    }
  }, [lens]);

  useEffect(() => {
    if (!visible) {
      auxAbortRef.current?.abort();
      auxAbortRef.current = null;
      setAuxRefreshing(false);
      return;
    }
    void loadAux();
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void loadAux();
      }
    }, 20_000);
    return () => {
      window.clearInterval(timer);
      auxAbortRef.current?.abort();
      auxAbortRef.current = null;
    };
  }, [visible, loadAux]);

  // 라우트 쿼리(?lens=...) 변경 시에만 외부 내비게이션 동기화 (탭 클릭과 되먹임 없음)
  useEffect(() => {
    if (prevLensParamRef.current === lensParam) return;
    prevLensParamRef.current = lensParam;
    const nextLens = parseLensParam(lensParam);
    setLens(nextLens);
    setLod2dMode(is2DDefaultLens(nextLens));
    setSelectedNodeId(null);
    setHoveredNodeId(null);
    setLayerFilter('ALL');
    setSearchQuery('');
    setPlaying(false);
  }, [lensParam]);

  // 4D 재생 루프 (시스템: day-cycle/kinetic · 전략: 최근 5거래일 · 모의매매/대시보드: 4종 가상 시나리오)
  useEffect(() => {
    if (!playing) return;
    if (lens === 'dashboard') {
      if (dashboardFourDMode !== 'scenario') return;
      const id = window.setInterval(() => {
        if (document.hidden) return;
        setDashboardStageIdx(prev => ((prev >= 3 ? 0 : prev + 1) as 0 | 1 | 2 | 3));
      }, 1700);
      return () => window.clearInterval(id);
    }
    if (lens === 'paper') {
      if (paperFourDMode !== 'scenario') return;
      const id = window.setInterval(() => {
        if (document.hidden) return;
        setPaperStageIdx(prev => ((prev >= 3 ? 0 : prev + 1) as 0 | 1 | 2 | 3));
      }, 1700);
      return () => window.clearInterval(id);
    }
    if (lens === 'strategy') {
      if (strategyFourDMode !== 'timeline') return;
      const id = window.setInterval(() => {
        if (document.hidden) return;
        setStrategyTimelineIdx(prev => (prev >= 4 ? 0 : prev + 1));
      }, 950);
      return () => window.clearInterval(id);
    }
    if (fourDMode !== 'day-cycle' && fourDMode !== 'kinetic') return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      if (fourDMode === 'day-cycle') {
        setDayProgress(prev => (prev >= 100 ? 0 : Number((prev + 2.5).toFixed(1))));
      } else {
        setKineticProgress(prev => (prev >= 100 ? 0 : Number((prev + 3.5).toFixed(1))));
      }
    }, 280);
    return () => window.clearInterval(id);
  }, [playing, lens, fourDMode, strategyFourDMode, paperFourDMode, dashboardFourDMode]);

  const workbenchSlice = useMemo(
    () => ({
      state: workbench.state,
      status: workbench.status,
      connection: workbench.connection,
      paperRisk: workbench.paperRisk,
      realtime: workbench.realtime,
      autopilot: workbench.autopilot,
      performanceSummary: workbench.performanceSummary,
      available: workbench.available,
    }),
    [
      workbench.state,
      workbench.status,
      workbench.connection,
      workbench.paperRisk,
      workbench.realtime,
      workbench.autopilot,
      workbench.performanceSummary,
      workbench.available,
    ],
  );

  // Minor 1: serverNow 결합 슬라이스는 대시보드 렌즈 전용으로 격리해 타 렌즈 메모 무효화를 0건으로 차단한다.
  const dashboardWorkbenchSlice = useMemo(
    () => ({
      ...workbenchSlice,
      serverNow: Number.isFinite(dashboardServerNow) ? dashboardServerNow : undefined,
    }),
    [workbenchSlice, dashboardServerNow],
  );

  // 라이브 텔레메트리 파생 (WorkbenchContext 재사용 · 민감 ID 0건 · 프레젠테이션 마스킹)
  const telemetry = useMemo(
    () => deriveLiveTelemetry(workbenchSlice, aux, presentationMode),
    [workbenchSlice, aux, presentationMode],
  );

  // 전략 렌즈 5층 그래프·오버레이·선택 관통 경로·최근 5거래일 신호 타임라인 순수 파생
  // M1: 시스템 렌즈 활성 시 조기 반환(null) · PM-03/m3: ref 부수효과 없이 interned links + topologyKey로 재빌드 차단
  const strategyGraph = useMemo(
    () =>
      buildStrategyLensGraphIfActive(lens, workbenchSlice, aux, {
        expandedClusters,
        selectedNodeId: lens === 'strategy' ? selectedNodeId : null,
        presentationMode,
      }),
    [lens, workbenchSlice, aux, expandedClusters, selectedNodeId, presentationMode],
  );

  // 모의매매 사용법 렌즈 5층 그래프·SSOT 막힘 진단 순수 파생 (비활성 렌즈 시 즉시 null 반환)
  const paperGraph = useMemo(
    () =>
      buildPaperLensGraphIfActive(lens, workbenchSlice, aux, {
        selectedNodeId: lens === 'paper' ? selectedNodeId : null,
        presentationMode,
      }),
    [lens, workbenchSlice, aux, selectedNodeId, presentationMode],
  );

  // 대시보드 총괄 관제 렌즈 5층 그래프·SSOT 진단 순수 파생 (비활성 렌즈 시 즉시 null 반환)
  const dashboardGraph = useMemo(
    () =>
      buildDashboardLensGraphIfActive(lens, dashboardWorkbenchSlice, aux, {
        selectedNodeId: lens === 'dashboard' ? selectedNodeId : null,
        presentationMode,
      }),
    [lens, dashboardWorkbenchSlice, aux, selectedNodeId, presentationMode],
  );

  const dashboardDeckMap = useMemo(
    () => new Map(DASHBOARD_LENS_DECKS.map(d => [d.id, d])),
    [],
  );
  const dashboardNodeMap = useMemo(
    () => new Map((dashboardGraph?.nodes ?? []).map(n => [n.id, n])),
    [dashboardGraph],
  );
  const dashboardScenarioState = useMemo(
    () => resolveDashboardScenarioState(dashboardScenarioId, dashboardStageIdx),
    [dashboardScenarioId, dashboardStageIdx],
  );

  const paperDeckMap = useMemo(
    () => new Map(PAPER_LENS_DECKS.map(d => [d.id, d])),
    [],
  );
  const paperNodeMap = useMemo(
    () => new Map((paperGraph?.nodes ?? []).map(n => [n.id, n])),
    [paperGraph],
  );
  const paperScenarioState = useMemo(
    () => resolvePaperScenarioState(paperScenarioId, paperStageIdx),
    [paperScenarioId, paperStageIdx],
  );

  const strategyDeckMap = useMemo(
    () => new Map(STRATEGY_LENS_DECKS.map(d => [d.id, d])),
    [],
  );
  const strategyNodeMap = useMemo(
    () => new Map((strategyGraph?.nodes ?? []).map(n => [n.id, n])),
    [strategyGraph],
  );

  // 4D 파생 상태 계산
  const dayCycleState = useMemo(() => resolveDayCycleState(dayProgress), [dayProgress]);
  const kineticState = useMemo(
    () => resolveKineticState(kineticScenarioId, kineticProgress),
    [kineticScenarioId, kineticProgress],
  );
  const blastResult = useMemo(
    () => computeBlastRadius(blastOriginId, ONTOLOGY_NODES, ONTOLOGY_LINKS, blastDepth),
    [blastOriginId, blastDepth],
  );
  const pathResult = useMemo(
    () => computeShortestPath(pathFromId, pathToId, ONTOLOGY_NODES, ONTOLOGY_LINKS),
    [pathFromId, pathToId],
  );

  // 캔버스에 전달할 활성 노드·링크·충격파·게이트 쉴드·콜아웃 집합
  const { activeNodeIds, activeLinkIds, wavefrontNodeIds, shieldGateIds, callouts } = useMemo(() => {
    const nodesSet = new Set<string>();
    const linksSet = new Set<string>();
    const waveSet = new Set<string>();
    const shieldSet = new Set<string>();
    let pins: FourDCalloutPin[] = [];

    if (fourDMode === 'day-cycle') {
      for (const id of dayCycleState.phase.activeNodeIds) nodesSet.add(id);
      for (const id of dayCycleState.activeLinkIds) linksSet.add(id);
      for (const id of dayCycleState.phase.shieldGateIds) shieldSet.add(id);
      pins = [...dayCycleState.phase.callouts];
    } else if (fourDMode === 'kinetic') {
      for (const id of kineticState.stage.activeNodeIds) nodesSet.add(id);
      for (const id of kineticState.activeLinkIds) linksSet.add(id);
      for (const id of kineticState.stage.wavefrontNodeIds) waveSet.add(id);
      for (const id of kineticState.stage.shieldGateIds) shieldSet.add(id);
      pins = [...kineticState.stage.callouts];
    } else if (fourDMode === 'blast') {
      for (const id of blastResult.affectedNodeIds) nodesSet.add(id);
      for (const id of blastResult.activeLinkIds) linksSet.add(id);
      for (const id of blastResult.interceptedGateIds) shieldSet.add(id);
      waveSet.add(blastResult.originId);
      pins = [...blastResult.callouts];
    } else if (fourDMode === 'path' && pathResult.found) {
      for (const id of pathResult.nodeIds) nodesSet.add(id);
      for (const id of pathResult.linkIds) linksSet.add(id);
      const fromNode = ONTOLOGY_NODE_MAP.get(pathResult.fromId);
      const toNode = ONTOLOGY_NODE_MAP.get(pathResult.toId);
      if (fromNode) {
        pins.push({ id: 'path-from', nodeId: fromNode.id, badge: '출발', title: fromNode.shortLabel, tone: 'info' });
      }
      if (toNode) {
        pins.push({ id: 'path-to', nodeId: toNode.id, badge: `도착 (${pathResult.hops}홉)`, title: toNode.shortLabel, tone: 'recovery' });
      }
    }

    return {
      activeNodeIds: nodesSet,
      activeLinkIds: linksSet,
      wavefrontNodeIds: waveSet,
      shieldGateIds: shieldSet,
      callouts: pins,
    };
  }, [fourDMode, dayCycleState, kineticState, blastResult, pathResult]);

  // 전략 렌즈 캔버스 활성 집합 + 4D 타임라인/펄스 병합
  const strategyCanvasState = useMemo(() => {
    const nodesSet = new Set<string>();
    const linksSet = new Set<string>();
    const waveSet = new Set<string>();
    const shieldSet = new Set<string>();
    const pins: FourDCalloutPin[] = [];

    if (!strategyGraph) {
      return {
        activeNodeIds: nodesSet,
        activeLinkIds: linksSet,
        wavefrontNodeIds: waveSet,
        shieldGateIds: shieldSet,
        callouts: pins,
      };
    }

    for (const id of strategyGraph.selectedThroughPath.nodeIds) nodesSet.add(id);
    for (const id of strategyGraph.selectedThroughPath.linkIds) linksSet.add(id);
    shieldSet.add('sl-l5-strategy-contract');
    for (const pin of strategyGraph.selectedThroughPath.callouts) pins.push(pin);

    if (telemetry.halted || telemetry.lossLatchLocked || telemetry.executionBuyHaltLocked) {
      shieldSet.add('sl-l4-effective-limits');
    }

    if (strategyFourDMode === 'timeline') {
      const safeIdx = Math.max(0, Math.min(strategyGraph.timelineDays.length - 1, strategyTimelineIdx));
      const day = strategyGraph.timelineDays[safeIdx];
      if (day) {
        for (const id of day.activeNodeIds) {
          nodesSet.add(id);
          waveSet.add(id);
        }
        if (pins.length === 0) {
          for (const sig of day.signals.slice(0, 3)) {
            pins.push({
              id: `sl-tl-pin-${sig.id}`,
              nodeId: sig.nodeId,
              badge: day.shortLabel,
              title: `${sig.strategyLabel} (${sig.signalLabel})`,
              tone: sig.tone === 'warning' ? 'warning' : 'info',
            });
          }
        }
      }
    } else {
      for (const id of strategyGraph.livePulseNodeIds) {
        waveSet.add(id);
      }
    }

    return {
      activeNodeIds: nodesSet,
      activeLinkIds: linksSet,
      wavefrontNodeIds: waveSet,
      shieldGateIds: shieldSet,
      callouts: pins,
    };
  }, [strategyGraph, strategyFourDMode, strategyTimelineIdx, telemetry.halted, telemetry.lossLatchLocked, telemetry.executionBuyHaltLocked]);

  // 모의매매 사용법 렌즈 캔버스 활성 집합 + 4D 가상 상황 재생 병합 (2D 흐름도·3D 입체 지도 공용)
  const paperCanvasState = useMemo(() => {
    const nodesSet = new Set<string>();
    const linksSet = new Set<string>();
    const waveSet = new Set<string>();
    const shieldSet = new Set<string>();
    const pins: FourDCalloutPin[] = [];

    if (!paperGraph) {
      return {
        activeNodeIds: nodesSet,
        activeLinkIds: linksSet,
        wavefrontNodeIds: waveSet,
        shieldGateIds: shieldSet,
        callouts: pins,
      };
    }

    shieldSet.add('pl-plane-l-lock');
    if (paperGraph.diagnosis.socketConflict.conflictActive) {
      shieldSet.add('pl-realtime-socket');
    }

    if (paperFourDMode === 'scenario') {
      for (const id of paperScenarioState.activeNodeIds) nodesSet.add(id);
      for (const id of paperScenarioState.activeLinkIds) linksSet.add(id);
      for (const id of paperScenarioState.wavefrontNodeIds) waveSet.add(id);
      for (const id of paperScenarioState.shieldGateIds) shieldSet.add(id);
      for (const pin of paperScenarioState.callouts) pins.push(pin);
    } else if (selectedNodeId && paperNodeMap.has(selectedNodeId)) {
      nodesSet.add(selectedNodeId);
      for (const link of paperGraph.links) {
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
    };
  }, [paperGraph, paperFourDMode, paperScenarioState, selectedNodeId, paperNodeMap]);

  // Major 3: 대시보드 총괄 관제 캔버스 강조 집합·오버레이 (시나리오 모드 시 실계좌 잠금과 100% 격리)
  const dashboardCanvasState = useMemo(
    () =>
      resolveDashboardCanvasState({
        graph: dashboardGraph,
        fourDMode: dashboardFourDMode,
        scenarioState: dashboardScenarioState,
        selectedNodeId: lens === 'dashboard' ? selectedNodeId : null,
      }),
    [dashboardGraph, dashboardFourDMode, dashboardScenarioState, lens, selectedNodeId],
  );

  const isStrategyView = lens === 'strategy' && strategyGraph !== null;
  const isPaperView = lens === 'paper' && paperGraph !== null;
  const isDashboardView = lens === 'dashboard' && dashboardGraph !== null;
  const activeDecks = isDashboardView
    ? dashboardGraph.decks
    : isPaperView
      ? paperGraph.decks
      : isStrategyView
        ? strategyGraph.decks
        : ONTOLOGY_DECKS;
  const activeDeckMap = isDashboardView
    ? dashboardDeckMap
    : isPaperView
      ? paperDeckMap
      : isStrategyView
        ? strategyDeckMap
        : ONTOLOGY_DECK_MAP;
  const activeNodes = isDashboardView
    ? dashboardGraph.nodes
    : isPaperView
      ? paperGraph.nodes
      : isStrategyView
        ? strategyGraph.nodes
        : ONTOLOGY_NODES;
  const activeLinks = isDashboardView
    ? dashboardGraph.links
    : isPaperView
      ? paperGraph.links
      : isStrategyView
        ? strategyGraph.links
        : ONTOLOGY_LINKS;
  const activeNodeMap = isDashboardView
    ? dashboardNodeMap
    : isPaperView
      ? paperNodeMap
      : isStrategyView
        ? strategyNodeMap
        : ONTOLOGY_NODE_MAP;
  const activeTicks = isDashboardView
    ? dashboardGraph.xAxisTicks
    : isPaperView
      ? paperGraph.xAxisTicks
      : isStrategyView
        ? strategyGraph.xAxisTicks
        : ONTOLOGY_X_AXIS_TICKS;

  const canvasTelemetry = useMemo(
    () =>
      isDashboardView
        ? { ...telemetry, nodeOverlays: dashboardCanvasState.canvasNodeOverlays }
        : isPaperView
          ? { ...telemetry, nodeOverlays: paperGraph.nodeOverlays }
          : isStrategyView
            ? { ...telemetry, nodeOverlays: strategyGraph.nodeOverlays }
            : telemetry,
    [isDashboardView, isPaperView, isStrategyView, telemetry, dashboardCanvasState, paperGraph, strategyGraph],
  );

  const selectedNode = useMemo(
    () => (selectedNodeId ? activeNodeMap.get(selectedNodeId) ?? null : null),
    [selectedNodeId, activeNodeMap],
  );
  // Major 3: 시나리오 모드에서도 우측 실시간 인스펙터는 실계좌 live 오버레이를 유지해 진단 패널 정합성을 보존한다.
  const selectedOverlay = selectedNode
    ? (isDashboardView ? dashboardGraph.nodeOverlays[selectedNode.id] : canvasTelemetry.nodeOverlays[selectedNode.id]) ?? null
    : null;
  const satellites = useMemo(
    () => (lens === 'system' ? buildSatellitesForNode(selectedNode, satelliteMode, telemetry) : []),
    [lens, selectedNode, satelliteMode, telemetry],
  );

  const selectedNeighbors = useMemo(() => {
    if (!selectedNode || lens !== 'system') return [];
    return ONTOLOGY_LINKS.filter(
      l => l.source === selectedNode.id || l.target === selectedNode.id,
    ).map(link => {
      const outgoing = link.source === selectedNode.id;
      const peerId = outgoing ? link.target : link.source;
      const peer = ONTOLOGY_NODE_MAP.get(peerId);
      return { link, outgoing, peer };
    });
  }, [selectedNode, lens]);

  const strategyFilterState: StrategyFilterState = useMemo(
    () => ({
      query: searchQuery,
      cluster: strategyClusterFilter,
      compatibility: strategyCompatFilter,
      activity: strategyActivityFilter,
    }),
    [searchQuery, strategyClusterFilter, strategyCompatFilter, strategyActivityFilter],
  );

  const filteredDirectory = useMemo(() => {
    if (isStrategyView) {
      return filterStrategyNodes(activeNodes, layerFilter, strategyFilterState, presentationMode);
    }
    const q = searchQuery.trim().toLowerCase();
    return activeNodes.filter(node => {
      if (layerFilter !== 'ALL' && node.layer !== layerFilter) return false;
      if (!q) return true;
      if (presentationMode) {
        return (
          node.label.toLowerCase().includes(q) ||
          node.shortLabel.toLowerCase().includes(q) ||
          node.layer.toLowerCase().includes(q)
        );
      }
      return (
        node.label.toLowerCase().includes(q) ||
        node.shortLabel.toLowerCase().includes(q) ||
        node.summary.toLowerCase().includes(q)
      );
    });
  }, [isStrategyView, activeNodes, layerFilter, strategyFilterState, presentationMode, searchQuery]);

  const currentLodMode: OntologyLodMode = lod2dMode
    ? 'micro'
    : cameraMode === 'orthographic' || explodeFactor >= 1.5
      ? 'meso'
      : 'macro';

  const handleTogglePresentationMode = () => {
    const next = !presentationMode;
    setPresentationMode(next);
    if (next) {
      // PM-04/m3: 프레젠테이션 모드 진입 시 검색창 민감 키워드 즉시 초기화 (StrictMode 순수성 유지)
      setSearchQuery('');
    }
  };

  const handleLensChange = (nextLens: OntologyLens) => {
    if (nextLens === lens) return;
    setLens(nextLens);
    // paper·dashboard 탭 진입 시 2D 기본 오픈 · system/strategy 복귀 시 기본 3D 유지
    setLod2dMode(is2DDefaultLens(nextLens));
    setSelectedNodeId(null);
    setHoveredNodeId(null);
    setLayerFilter('ALL');
    setSearchQuery('');
    setStrategyClusterFilter(DEFAULT_STRATEGY_FILTER_STATE.cluster);
    setStrategyCompatFilter(DEFAULT_STRATEGY_FILTER_STATE.compatibility);
    setStrategyActivityFilter(DEFAULT_STRATEGY_FILTER_STATE.activity);
    setPlaying(false);
  };

  const handleToggleCluster = useCallback((clusterId: StrategyClusterId) => {
    setExpandedClusters(prev => {
      const next = new Set(prev);
      if (next.has(clusterId)) next.delete(clusterId);
      else next.add(clusterId);
      return next;
    });
  }, []);

  const handleSelectCanvasNode = useCallback(
    (nodeId: string | null) => {
      if (lens === 'strategy' && nodeId) {
        const hitNode = strategyNodeMap.get(nodeId);
        if (hitNode?.isClusterHub && hitNode.clusterId) {
          handleToggleCluster(hitNode.clusterId);
        }
      }
      setSelectedNodeId(nodeId);
    },
    [lens, strategyNodeMap, handleToggleCluster],
  );

  const handleSelectSignalNode = useCallback(
    (nodeId: string, clusterId: StrategyClusterId) => {
      setExpandedClusters(prev => {
        if (prev.has(clusterId)) return prev;
        const next = new Set(prev);
        next.add(clusterId);
        return next;
      });
      setSelectedNodeId(nodeId);
    },
    [],
  );

  const handleModeChange = (next: FourDMode) => {
    setFourDMode(next);
    if (next === 'off' || next === 'blast' || next === 'path') {
      setPlaying(false);
    }
  };

  const handleStrategyModeChange = (next: StrategyFourDMode) => {
    setStrategyFourDMode(next);
    if (next === 'live') {
      setPlaying(false);
    }
  };

  const handlePaperModeChange = (next: PaperFourDMode) => {
    setPaperFourDMode(next);
    if (next === 'live') {
      setPlaying(false);
    }
  };

  const handleDashboardModeChange = (next: DashboardFourDMode) => {
    setDashboardFourDMode(next);
    if (next === 'live') {
      setPlaying(false);
    }
  };

  return (
    <div
      className={`ontology-page${fullscreen ? ' is-fullscreen' : ''}`}
      data-testid="ontology-page"
    >
      {lens === 'dashboard' && <DashboardClockSubscriber onServerNow={handleDashboardServerNow} />}
      {/* 상단 라이브 텔레메트리 + 렌즈 전환 + 브리핑 제어 HUD */}
      <section className="ontology-hud-bar" aria-label="온톨로지 3D/4D 라이브 제어 바">
        <div className="ontology-hud-status">
          <div className="ontology-lens-switch" role="tablist" aria-label="온톨로지 렌즈 전환">
            <button
              type="button"
              role="tab"
              aria-selected={lens === 'system'}
              className={lens === 'system' ? 'active' : undefined}
              data-testid="ontology-lens-system"
              onClick={() => handleLensChange('system')}
            >
              <span>시스템 렌즈</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={lens === 'strategy'}
              className={lens === 'strategy' ? 'active' : undefined}
              data-testid="ontology-lens-strategy"
              onClick={() => handleLensChange('strategy')}
            >
              <span>전략 렌즈</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={lens === 'paper'}
              className={lens === 'paper' ? 'active' : undefined}
              data-testid="ontology-lens-paper"
              onClick={() => handleLensChange('paper')}
            >
              <span>모의매매 사용법</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={lens === 'dashboard'}
              className={lens === 'dashboard' ? 'active' : undefined}
              data-testid="ontology-lens-dashboard"
              onClick={() => handleLensChange('dashboard')}
            >
              <span>대시보드 관제</span>
            </button>
          </div>
          {isDashboardView ? (
            <>
              <span
                className={`ontology-pill ${
                  dashboardGraph.diagnosis.phasePlainTone === 'alert'
                    ? 'is-alert'
                    : dashboardGraph.diagnosis.phasePlainTone === 'warning'
                      ? 'is-warning'
                      : dashboardGraph.diagnosis.phasePlainTone === 'active'
                        ? 'is-active'
                        : 'is-safe'
                }`}
                data-testid="ontology-dashboard-status-pill"
              >
                <Shield size={13} aria-hidden="true" />
                {dashboardGraph.diagnosis.phasePlainBadge}
              </span>
              <span
                className={`ontology-pill ${
                  dashboardGraph.diagnosis.hudShieldTone === 'alert'
                    ? 'is-alert'
                    : dashboardGraph.diagnosis.hudShieldTone === 'warning'
                      ? 'is-warning'
                      : dashboardGraph.diagnosis.hudShieldTone === 'active'
                        ? 'is-active'
                        : ''
                }`}
                data-testid="ontology-dashboard-shield-pill"
              >
                <Zap size={13} aria-hidden="true" />
                {dashboardGraph.diagnosis.hudShieldBadge}
              </span>
              <span className="ontology-pill metric" data-testid="ontology-live-equity">
                {dashboardGraph.diagnosis.hudAccountBadge}
              </span>
            </>
          ) : isPaperView ? (
            <>
              <span
                className={`ontology-pill ${
                  paperGraph.diagnosis.headlineTone === 'alert'
                    ? 'is-alert'
                    : paperGraph.diagnosis.headlineTone === 'active'
                      ? 'is-active'
                      : 'is-safe'
                }`}
                data-testid="ontology-paper-status-pill"
              >
                <Shield size={13} aria-hidden="true" />
                {paperGraph.diagnosis.headlineBadge}
              </span>
              <span
                className={`ontology-pill ${paperGraph.diagnosis.socketConflict.conflictActive ? 'is-alert' : ''}`}
                data-testid="ontology-paper-socket-pill"
              >
                <Zap size={13} aria-hidden="true" />
                {paperGraph.diagnosis.socketConflict.hudPillText}
              </span>
              <span className="ontology-pill is-safe">
                <Layers size={13} aria-hidden="true" />
                5단계 · 4D 시나리오 4종 · 읽기 전용
              </span>
              <span className="ontology-pill metric" data-testid="ontology-live-equity">
                KIS 모의 자산 <strong>{paperGraph.diagnosis.hudEquityDisplay}</strong> · 예수금 <strong>{paperGraph.diagnosis.hudCashDisplay}</strong>
              </span>
            </>
          ) : !isStrategyView ? (
            <>
              <span
                className={`ontology-pill plane ${!presentationMode && telemetry.activePlaneId === 'plane-p-paper' ? 'is-live' : ''}`}
                data-testid="ontology-live-plane"
              >
                <Layers size={13} aria-hidden="true" />
                {telemetry.activePlaneLabel}
              </span>
              <span className={`ontology-pill ${!presentationMode && telemetry.armed ? 'is-active' : ''}`}>
                <Zap size={13} aria-hidden="true" />
                {presentationMode ? '자율 상태 비공개' : telemetry.armed ? '자율 무장(ARMED)' : '비무장'}
              </span>
              <span className={`ontology-pill ${telemetry.halted || telemetry.unresolvedCount > 0 ? 'is-alert' : 'is-safe'}`}>
                <Shield size={13} aria-hidden="true" />
                {telemetry.halted
                  ? '긴급정지 ON'
                  : telemetry.unresolvedCount > 0
                    ? `미해소 ${formatOntologyCount(telemetry.unresolvedCount, '건', presentationMode)}`
                    : '4대 Hard Gate 정상'}
              </span>
              <span className="ontology-pill metric" data-testid="ontology-live-equity">
                자산 <strong>{telemetry.equityDisplay}</strong> · 예수금 <strong>{telemetry.cashDisplay}</strong>
              </span>
            </>
          ) : (
            <>
              <span className="ontology-pill is-safe" data-testid="ontology-strategy-catalog-pill">
                <Layers size={13} aria-hidden="true" />
                카탈로그 {strategyGraph.counts.staticTotal}종 · 프리셋 {strategyGraph.counts.beginnerPresets}종
              </span>
              <span
                className={`ontology-pill ${!presentationMode && strategyGraph.counts.savedUserActive > 0 ? 'is-active' : ''}`}
                data-testid="ontology-strategy-user-count-pill"
              >
                <Zap size={13} aria-hidden="true" />
                {presentationMode
                  ? '저장 전략 ••/•• (실가동 ••)'
                  : `저장 전략 ${strategyGraph.counts.savedUserShown}/30 (실가동 ${strategyGraph.counts.savedUserActive})`}
              </span>
              <span className="ontology-pill">
                <Shield size={13} aria-hidden="true" />
                SignalBook {strategyGraph.counts.signalBookFamilies}계통 · 표시 전용
              </span>
              <span className="ontology-pill metric" data-testid="ontology-live-equity">
                자산 <strong>{telemetry.equityDisplay}</strong> · 예수금 <strong>{telemetry.cashDisplay}</strong>
              </span>
            </>
          )}
        </div>

        <div className="ontology-hud-controls">
          <button
            type="button"
            className={`ontology-btn${presentationMode ? ' active-mask' : ''}`}
            aria-pressed={presentationMode}
            data-testid="ontology-presentation-toggle"
            onClick={handleTogglePresentationMode}
          >
            {presentationMode ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
            <span>{presentationMode ? '프레젠테이션 마스킹 ON' : '프레젠테이션 모드'}</span>
          </button>

          <button
            type="button"
            className={`ontology-btn${lod2dMode ? ' active' : ''}`}
            aria-pressed={lod2dMode}
            data-testid="ontology-lod-2d-toggle"
            onClick={() => setLod2dMode(v => !v)}
          >
            <Cpu size={14} aria-hidden="true" />
            <span>
              {isDashboardView
                ? lod2dMode
                  ? '2D 관제 보드 ON'
                  : '2D 관제 보드'
                : isPaperView
                  ? lod2dMode
                    ? '2D 사용 흐름도 ON'
                    : '2D 사용 흐름도'
                  : lod2dMode
                    ? '2D 정밀 회로도 ON'
                    : '2D 정밀 회로도'}
            </span>
          </button>

          <span className="ontology-lod-pill" data-testid="ontology-lod-indicator">
            {currentLodMode === 'micro'
              ? 'LOD · Micro 2D'
              : currentLodMode === 'meso'
                ? 'LOD · Meso CAD'
                : 'LOD · Macro 3D'}
          </span>

          <button
            type="button"
            className={`ontology-btn${cameraMode === 'orthographic' ? ' active' : ''}`}
            aria-pressed={cameraMode === 'orthographic'}
            data-testid="ontology-camera-toggle"
            onClick={() => {
              setLod2dMode(false);
              setCameraMode(m => (m === 'perspective' ? 'orthographic' : 'perspective'));
            }}
          >
            <Compass size={14} aria-hidden="true" />
            <span>{cameraMode === 'perspective' ? '원근 3D' : '직교 CAD'}</span>
          </button>

          <label className="ontology-slider-control">
            <span>층간 분해</span>
            <input
              type="range"
              min={EXPLODE_MIN}
              max={EXPLODE_MAX}
              step={0.1}
              value={explodeFactor}
              data-testid="ontology-explode-slider"
              aria-label="층간 분해 배수"
              onChange={e => setExplodeFactor(Number(e.target.value))}
            />
            <span className="ontology-slider-val" data-testid="ontology-explode-value">
              {explodeFactor.toFixed(1)}x
            </span>
          </label>

          <button
            type="button"
            className={`ontology-btn${quality === 'high' ? ' active' : ''}`}
            aria-pressed={quality === 'high'}
            data-testid="ontology-quality-toggle"
            onClick={() => setQuality(q => (q === 'high' ? 'standard' : 'high'))}
          >
            <Sparkles size={14} aria-hidden="true" />
            <span>{quality === 'high' ? '고화질' : '표준'}</span>
          </button>

          <button
            type="button"
            className="ontology-btn"
            aria-label="카메라 초기화"
            onClick={() => setResetToken(n => n + 1)}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span>초기화</span>
          </button>

          <button
            type="button"
            className="ontology-btn"
            aria-label="보조 원장 요약 새로고침"
            disabled={auxRefreshing}
            onClick={() => void loadAux()}
          >
            <RefreshCw size={14} className={auxRefreshing ? 'spin' : undefined} aria-hidden="true" />
            <span>새로고침</span>
          </button>

          <button
            ref={fullscreenBtnRef}
            type="button"
            className={`ontology-btn${fullscreen ? ' active' : ''}`}
            aria-pressed={fullscreen}
            data-testid="ontology-fullscreen-toggle"
            onClick={() => setFullscreen(f => !f)}
          >
            {fullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            <span>{fullscreen ? '브리핑 종료 (Esc)' : '전체화면 브리핑'}</span>
          </button>
        </div>
      </section>

      {/* 4D 타임라인 · 장애 파급 · Blast · 최단 경로(시스템) 또는 5거래일(전략) 또는 4종 시나리오(모의매매/대시보드) 제어 덱 */}
      {isDashboardView ? (
        <DashboardLensFourDDeck
          graph={dashboardGraph}
          mode={dashboardFourDMode}
          scenarioId={dashboardScenarioId}
          stageIndex={dashboardStageIdx}
          activeScenario={dashboardScenarioState.scenario}
          activeStage={dashboardScenarioState.stage}
          playing={playing}
          is2DView={lod2dMode}
          onModeChange={handleDashboardModeChange}
          onScenarioChange={nextId => {
            setDashboardScenarioId(nextId);
            setDashboardStageIdx(0);
            setPlaying(false);
          }}
          onStageChange={idx => {
            setDashboardStageIdx(idx);
            setPlaying(false);
          }}
          onTogglePlaying={() => setPlaying(p => !p)}
          onToggleViewMode={to2D => setLod2dMode(to2D)}
        />
      ) : isPaperView ? (
        <PaperLensFourDDeck
          graph={paperGraph}
          mode={paperFourDMode}
          scenarioId={paperScenarioId}
          stageIndex={paperStageIdx}
          activeScenario={paperScenarioState.scenario}
          activeStage={paperScenarioState.stage}
          playing={playing}
          is2DView={lod2dMode}
          onModeChange={handlePaperModeChange}
          onScenarioChange={nextId => {
            setPaperScenarioId(nextId);
            setPaperStageIdx(0);
            setPlaying(false);
          }}
          onStageChange={idx => {
            setPaperStageIdx(idx);
            setPlaying(false);
          }}
          onTogglePlaying={() => setPlaying(p => !p)}
          onToggleViewMode={to2D => setLod2dMode(to2D)}
        />
      ) : isStrategyView ? (
        <StrategyLensFourDDeck
          graph={strategyGraph}
          mode={strategyFourDMode}
          playing={playing}
          timelineIndex={strategyTimelineIdx}
          expandedClusters={expandedClusters}
          presentationMode={presentationMode}
          onModeChange={handleStrategyModeChange}
          onTogglePlaying={() => setPlaying(p => !p)}
          onTimelineIndexChange={idx => {
            setPlaying(false);
            setStrategyTimelineIdx(idx);
          }}
          onToggleCluster={handleToggleCluster}
          onSelectSignalNode={handleSelectSignalNode}
        />
      ) : (
      <section className="ontology-4d-deck" aria-label="4D 시뮬레이션 및 분석 제어">
        <div className="ontology-mode-tabs" role="tablist" aria-label="4D 시각화 모드">
          <button
            type="button"
            role="tab"
            aria-selected={fourDMode === 'off'}
            className={fourDMode === 'off' ? 'active' : undefined}
            data-testid="ontology-mode-off"
            onClick={() => handleModeChange('off')}
          >
            <Box size={14} aria-hidden="true" />
            <span>실시간 3D</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={fourDMode === 'day-cycle'}
            className={fourDMode === 'day-cycle' ? 'active' : undefined}
            data-testid="ontology-mode-day-cycle"
            onClick={() => handleModeChange('day-cycle')}
          >
            <Play size={14} aria-hidden="true" />
            <span>하루 장 타임라인</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={fourDMode === 'kinetic'}
            className={fourDMode === 'kinetic' ? 'active' : undefined}
            data-testid="ontology-mode-kinetic"
            onClick={() => handleModeChange('kinetic')}
          >
            <Shield size={14} aria-hidden="true" />
            <span>장애 파급 시뮬레이션</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={fourDMode === 'blast'}
            className={fourDMode === 'blast' ? 'active' : undefined}
            data-testid="ontology-mode-blast"
            onClick={() => handleModeChange('blast')}
          >
            <Radar size={14} aria-hidden="true" />
            <span>자유 영향 반경 (Blast)</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={fourDMode === 'path'}
            className={fourDMode === 'path' ? 'active' : undefined}
            data-testid="ontology-mode-path"
            onClick={() => handleModeChange('path')}
          >
            <RouteIcon size={14} aria-hidden="true" />
            <span>최단 경로</span>
          </button>
        </div>

        {fourDMode === 'day-cycle' && (
          <div className="ontology-4d-panel" data-testid="ontology-day-cycle-panel">
            <div className="ontology-4d-row">
              <button
                type="button"
                className="ontology-btn active"
                onClick={() => setPlaying(p => !p)}
              >
                {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                <span>{playing ? '일시정지' : '타임라인 재생'}</span>
              </button>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={Math.round(dayProgress)}
                aria-label="하루 장 타임라인 진행률"
                onChange={e => {
                  setPlaying(false);
                  setDayProgress(Number(e.target.value));
                }}
              />
              <span className="ontology-phase-badge">{dayCycleState.phase.timeLabel} KST</span>
            </div>
            <div className="ontology-step-chips">
              {DAY_CYCLE_PHASES.map((phase, idx) => (
                <button
                  key={phase.id}
                  type="button"
                  className={idx === dayCycleState.phaseIndex ? 'active' : undefined}
                  onClick={() => {
                    setPlaying(false);
                    setDayProgress(phase.startPct + 2);
                  }}
                >
                  <strong>{phase.timeLabel}</strong>
                  <span>{phase.title.split('·')[0].trim()}</span>
                </button>
              ))}
            </div>
            <p className="ontology-4d-summary" aria-live={playing ? 'off' : 'polite'}>
              <strong>{dayCycleState.phase.title}</strong> — {dayCycleState.phase.summary}
            </p>
          </div>
        )}

        {fourDMode === 'kinetic' && (
          <div className="ontology-4d-panel" data-testid="ontology-kinetic-panel">
            <div className="ontology-scenario-chips">
              {KINETIC_SCENARIOS.map(sc => (
                <button
                  key={sc.id}
                  type="button"
                  className={sc.id === kineticScenarioId ? 'active' : undefined}
                  data-testid={`ontology-scenario-${sc.id}`}
                  onClick={() => {
                    setKineticScenarioId(sc.id);
                    setKineticProgress(58);
                    setPlaying(false);
                  }}
                >
                  {sc.shortTitle}
                </button>
              ))}
            </div>
            <div className="ontology-4d-row">
              <button
                type="button"
                className="ontology-btn active"
                onClick={() => setPlaying(p => !p)}
              >
                {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                <span>{playing ? '일시정지' : '파급 재생'}</span>
              </button>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={Math.round(kineticProgress)}
                aria-label="장애 파급 시뮬레이션 진행률"
                onChange={e => {
                  setPlaying(false);
                  setKineticProgress(Number(e.target.value));
                }}
              />
              <span className="ontology-phase-badge danger">{kineticState.stage.stepLabel}</span>
            </div>
            <div className="ontology-step-chips four">
              {kineticState.scenario.stages.map(st => (
                <button
                  key={st.stepLabel}
                  type="button"
                  className={st.stageIndex === kineticState.stageIndex ? 'active' : undefined}
                  onClick={() => {
                    setPlaying(false);
                    setKineticProgress(st.stageIndex * 25 + 12);
                  }}
                >
                  <strong>{st.stepLabel}</strong>
                  <span>{st.title}</span>
                </button>
              ))}
            </div>
            <p className="ontology-4d-summary" aria-live={playing ? 'off' : 'polite'}>
              <strong>{kineticState.stage.title}</strong> — {kineticState.stage.summary}
            </p>
          </div>
        )}

        {fourDMode === 'blast' && (
          <div className="ontology-4d-panel" data-testid="ontology-blast-panel">
            <div className="ontology-4d-row wrap">
              <label className="ontology-inline-field">
                <span>진원지 노드</span>
                <select
                  value={blastOriginId}
                  data-testid="ontology-blast-origin"
                  onChange={e => setBlastOriginId(e.target.value)}
                >
                  {ONTOLOGY_NODES.map(n => (
                    <option key={n.id} value={n.id}>
                      [{n.layer}] {n.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="ontology-inline-field">
                <span>탐색 홉</span>
                <select
                  value={blastDepth}
                  onChange={e => setBlastDepth(Number(e.target.value))}
                >
                  {[1, 2, 3, 4].map(d => (
                    <option key={d} value={d}>
                      최대 {d}홉
                    </option>
                  ))}
                </select>
              </label>
              <span className="ontology-phase-badge" data-testid="ontology-blast-summary">
                영향 노드 {blastResult.affectedNodeIds.length}개 · 차단 게이트 {blastResult.interceptedGateIds.length}개
              </span>
            </div>
            <p className="ontology-4d-summary" aria-live="polite">
              진원지 <strong>{ONTOLOGY_NODE_MAP.get(blastResult.originId)?.label}</strong>에서 출발한 파급이{' '}
              {blastResult.interceptedGateIds.length > 0
                ? `${blastResult.interceptedGateIds.map(id => ONTOLOGY_NODE_MAP.get(id)?.shortLabel).join(', ')} 방어막에서 차단됩니다.`
                : '하류 연결 경로를 따라 확산합니다.'}
            </p>
          </div>
        )}

        {fourDMode === 'path' && (
          <div className="ontology-4d-panel" data-testid="ontology-path-panel">
            <div className="ontology-4d-row wrap">
              <label className="ontology-inline-field">
                <span>출발 노드</span>
                <select
                  value={pathFromId}
                  data-testid="ontology-path-from"
                  onChange={e => setPathFromId(e.target.value)}
                >
                  {ONTOLOGY_NODES.map(n => (
                    <option key={n.id} value={n.id}>
                      [{n.layer}] {n.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="ontology-inline-field">
                <span>도착 노드</span>
                <select
                  value={pathToId}
                  data-testid="ontology-path-to"
                  onChange={e => setPathToId(e.target.value)}
                >
                  {ONTOLOGY_NODES.map(n => (
                    <option key={n.id} value={n.id}>
                      [{n.layer}] {n.label}
                    </option>
                  ))}
                </select>
              </label>
              <span className="ontology-phase-badge" data-testid="ontology-path-hops">
                {pathResult.found ? `최단 ${pathResult.hops}홉` : '연결 경로 없음'}
              </span>
            </div>
            {pathResult.found && (
              <div className="ontology-path-trail" aria-live="polite">
                {pathResult.nodeIds.map((id, idx) => (
                  <span key={id} className="ontology-path-step">
                    <button type="button" onClick={() => setSelectedNodeId(id)}>
                      {ONTOLOGY_NODE_MAP.get(id)?.shortLabel ?? id}
                    </button>
                    {idx < pathResult.nodeIds.length - 1 && <ArrowRight size={12} aria-hidden="true" />}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
      )}

      {/* 메인 3단 공간 워크스페이스 (좌: 키보드 객체 목록 · 중: 3D/4D 캔버스 · 우: Object Explorer) */}
      <div className="ontology-workspace-grid">
        <aside className="ontology-directory" aria-label="온톨로지 객체 디렉터리">
          <div className="ontology-panel-head">
            <h2>
              {isDashboardView
                ? `대시보드 관제 목록 (${filteredDirectory.length})`
                : isPaperView
                  ? `모의매매 5단계 목록 (${filteredDirectory.length})`
                  : isStrategyView
                    ? `전략·계층 목록 (${presentationMode ? '••' : filteredDirectory.length})`
                    : `객체 목록 (${filteredDirectory.length})`}
            </h2>
            {selectedNodeId && (
              <button
                type="button"
                className="ontology-clear-btn"
                onClick={() => setSelectedNodeId(null)}
              >
                선택 해제
              </button>
            )}
          </div>
          <input
            type="search"
            className="ontology-search"
            data-testid="ontology-search-input"
            placeholder={
              presentationMode
                ? '마스킹 라벨·계층 검색...'
                : lens === 'dashboard'
                  ? '타임라인·방어막·계좌·경보 검색...'
                  : lens === 'paper'
                    ? '단계·기능·안전 한도 검색...'
                    : lens === 'strategy'
                      ? '전략·지표·가드레일 검색...'
                      : '노드·게이트·평면 검색...'
            }
            aria-label="온톨로지 객체 검색"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
          />
          {isStrategyView && (
            <div className="ontology-strategy-filters" data-testid="ontology-strategy-filters">
              <select
                aria-label="전략 6계통 필터"
                data-testid="ontology-filter-cluster"
                value={strategyClusterFilter}
                onChange={e => {
                  const next = e.target.value as 'ALL' | StrategyClusterId;
                  setStrategyClusterFilter(next);
                  if (next !== 'ALL') {
                    setExpandedClusters(prev => {
                      if (prev.has(next)) return prev;
                      const updated = new Set(prev);
                      updated.add(next);
                      return updated;
                    });
                  }
                }}
              >
                <option value="ALL">계통 전체 (6계통)</option>
                <option value="single">단일 규칙 (11종)</option>
                <option value="portfolio">포트폴리오 (5종)</option>
                <option value="p1">P1 · 앙상블 (4종)</option>
                <option value="preset">초보 프리셋 (5종)</option>
                <option value="user">
                  {presentationMode ? '저장 전략 (비공개)' : `저장 전략 (${strategyGraph.counts.savedUserShown})`}
                </option>
                <option value="signalbook">SignalBook (4계통)</option>
              </select>

              <div className="ontology-strategy-filter-row">
                <select
                  aria-label="환경 호환성 필터"
                  data-testid="ontology-filter-compat"
                  value={strategyCompatFilter}
                  onChange={e => setStrategyCompatFilter(e.target.value as StrategyCompatibilityFilter)}
                >
                  <option value="all">호환성 전체</option>
                  <option value="demo">DEMO 호환</option>
                  <option value="kis-paper">KIS 모의 호환</option>
                  <option value="daily-only">일봉·연구 전용</option>
                </select>
                <select
                  aria-label="실행 활성 상태 필터"
                  data-testid="ontology-filter-activity"
                  value={strategyActivityFilter}
                  onChange={e => setStrategyActivityFilter(e.target.value as StrategyActivityFilter)}
                >
                  <option value="all">실행 상태 전체</option>
                  <option value="active">실가동·활성</option>
                  <option value="inactive">대기·비활성</option>
                </select>
              </div>
            </div>
          )}
          <div className="ontology-layer-filters" role="group" aria-label="계층 필터">
            <button
              type="button"
              className={layerFilter === 'ALL' ? 'active' : undefined}
              onClick={() => setLayerFilter('ALL')}
            >
              전체
            </button>
            {activeDecks.map(deck => (
              <button
                key={deck.id}
                type="button"
                className={layerFilter === deck.id ? 'active' : undefined}
                onClick={() => setLayerFilter(deck.id)}
              >
                {deck.id}
              </button>
            ))}
          </div>
          <ul className="ontology-node-list">
            {filteredDirectory.map(node => {
              const overlay = isDashboardView
                ? dashboardGraph.nodeOverlays[node.id]
                : canvasTelemetry.nodeOverlays[node.id];
              const isSelected = selectedNodeId === node.id;
              return (
                <li key={node.id}>
                  <button
                    type="button"
                    className={`ontology-node-item${isSelected ? ' selected' : ''}${node.isInstancedMember ? ' is-member' : ''}`}
                    data-testid={`ontology-node-btn-${node.id}`}
                    aria-pressed={isSelected}
                    onClick={() => {
                      if (lens === 'strategy' && node.isClusterHub && node.clusterId) {
                        handleToggleCluster(node.clusterId);
                        setSelectedNodeId(node.id);
                      } else {
                        setSelectedNodeId(isSelected ? null : node.id);
                      }
                    }}
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() => setHoveredNodeId(prev => (prev === node.id ? null : prev))}
                  >
                    <span
                      className="ontology-layer-dot"
                      style={{ background: activeDeckMap.get(node.layer)?.accent }}
                    />
                    <span className="ontology-node-item-body">
                      <strong>{node.label}</strong>
                      <small>{overlay?.statusBadge ?? node.layer}</small>
                    </span>
                    <span className="ontology-node-layer-code">{node.layer}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>

        {/* 중앙 3D/4D 캔버스 또는 2D 대시보드 관제 보드 / 2D 사용 흐름도 / Semantic LOD Micro 2D SVG 정밀 회로도 무대 */}
        <section className="ontology-stage-card" aria-label="5층 3D/4D 아키텍처 캔버스">
          {lod2dMode && isDashboardView ? (
            <DashboardControlBoardView
              graph={dashboardGraph}
              canvasNodeOverlays={dashboardCanvasState.canvasNodeOverlays}
              selectedNodeId={selectedNodeId}
              fourDMode={dashboardFourDMode}
              activeScenario={dashboardScenarioState.scenario}
              activeStage={dashboardScenarioState.stage}
              activeNodeIds={dashboardCanvasState.activeNodeIds}
              activeLinkIds={dashboardCanvasState.activeLinkIds}
              callouts={dashboardCanvasState.callouts}
              presentationMode={presentationMode}
              reducedMotion={reducedMotion}
              onSelectNode={setSelectedNodeId}
              onNavigate={navigate}
              onSwitchTo3D={() => setLod2dMode(false)}
            />
          ) : lod2dMode && isPaperView ? (
            <PaperGuideFlowView
              graph={paperGraph}
              selectedNodeId={selectedNodeId}
              fourDMode={paperFourDMode}
              activeScenario={paperScenarioState.scenario}
              activeStage={paperScenarioState.stage}
              activeNodeIds={paperCanvasState.activeNodeIds}
              activeLinkIds={paperCanvasState.activeLinkIds}
              callouts={paperCanvasState.callouts}
              presentationMode={presentationMode}
              reducedMotion={reducedMotion}
              onSelectNode={setSelectedNodeId}
              onNavigate={navigate}
              onSwitchTo3D={() => setLod2dMode(false)}
            />
          ) : lod2dMode ? (
            <Micro2DCircuitView
              lens={lens}
              strategyGraph={strategyGraph}
              systemNodes={ONTOLOGY_NODES}
              systemLinks={ONTOLOGY_LINKS}
              telemetry={canvasTelemetry}
              selectedNodeId={selectedNodeId}
              timelineIndex={strategyTimelineIdx}
              presentationMode={presentationMode}
              reducedMotion={reducedMotion}
              onSelectNode={setSelectedNodeId}
              onTimelineIndexChange={idx => {
                setPlaying(false);
                setStrategyTimelineIdx(idx);
              }}
              onBackTo3D={() => setLod2dMode(false)}
            />
          ) : (
            <Suspense
              fallback={
                <Fallback25DOntologyCanvas
                  isSuspenseFallback
                  nodes={activeNodes}
                  links={activeLinks}
                  decks={activeDecks}
                  xAxisTicks={activeTicks}
                  telemetry={canvasTelemetry}
                  selectedNodeId={selectedNodeId}
                  hoveredNodeId={hoveredNodeId}
                  activeNodeIds={
                    isDashboardView
                      ? dashboardCanvasState.activeNodeIds
                      : isPaperView
                        ? paperCanvasState.activeNodeIds
                        : isStrategyView
                          ? strategyCanvasState.activeNodeIds
                          : activeNodeIds
                  }
                  activeLinkIds={
                    isDashboardView
                      ? dashboardCanvasState.activeLinkIds
                      : isPaperView
                        ? paperCanvasState.activeLinkIds
                        : isStrategyView
                          ? strategyCanvasState.activeLinkIds
                          : activeLinkIds
                  }
                  wavefrontNodeIds={
                    isDashboardView
                      ? dashboardCanvasState.wavefrontNodeIds
                      : isPaperView
                        ? paperCanvasState.wavefrontNodeIds
                        : isStrategyView
                          ? strategyCanvasState.wavefrontNodeIds
                          : wavefrontNodeIds
                  }
                  shieldGateIds={
                    isDashboardView
                      ? dashboardCanvasState.shieldGateIds
                      : isPaperView
                        ? paperCanvasState.shieldGateIds
                        : isStrategyView
                          ? strategyCanvasState.shieldGateIds
                          : shieldGateIds
                  }
                  satellites={satellites}
                  callouts={
                    isDashboardView
                      ? dashboardCanvasState.callouts
                      : isPaperView
                        ? paperCanvasState.callouts
                        : isStrategyView
                          ? strategyCanvasState.callouts
                          : callouts
                  }
                  cameraMode={cameraMode}
                  explodeFactor={explodeFactor}
                  quality={quality}
                  reducedMotion={reducedMotion}
                  resetToken={resetToken}
                  onSelectNode={handleSelectCanvasNode}
                  onHoverNode={setHoveredNodeId}
                />
              }
            >
              <ThreeOntologyCanvas
                nodes={activeNodes}
                links={activeLinks}
                decks={activeDecks}
                xAxisTicks={activeTicks}
                telemetry={canvasTelemetry}
                selectedNodeId={selectedNodeId}
                hoveredNodeId={hoveredNodeId}
                activeNodeIds={
                  isDashboardView
                    ? dashboardCanvasState.activeNodeIds
                    : isPaperView
                      ? paperCanvasState.activeNodeIds
                      : isStrategyView
                        ? strategyCanvasState.activeNodeIds
                        : activeNodeIds
                }
                activeLinkIds={
                  isDashboardView
                    ? dashboardCanvasState.activeLinkIds
                    : isPaperView
                      ? paperCanvasState.activeLinkIds
                      : isStrategyView
                        ? strategyCanvasState.activeLinkIds
                        : activeLinkIds
                }
                wavefrontNodeIds={
                  isDashboardView
                    ? dashboardCanvasState.wavefrontNodeIds
                    : isPaperView
                      ? paperCanvasState.wavefrontNodeIds
                      : isStrategyView
                        ? strategyCanvasState.wavefrontNodeIds
                        : wavefrontNodeIds
                }
                shieldGateIds={
                  isDashboardView
                    ? dashboardCanvasState.shieldGateIds
                    : isPaperView
                      ? paperCanvasState.shieldGateIds
                      : isStrategyView
                        ? strategyCanvasState.shieldGateIds
                        : shieldGateIds
                }
                satellites={satellites}
                callouts={
                  isDashboardView
                    ? dashboardCanvasState.callouts
                    : isPaperView
                      ? paperCanvasState.callouts
                      : isStrategyView
                        ? strategyCanvasState.callouts
                        : callouts
                }
                cameraMode={cameraMode}
                explodeFactor={explodeFactor}
                quality={quality}
                reducedMotion={reducedMotion}
                resetToken={resetToken}
                onSelectNode={handleSelectCanvasNode}
                onHoverNode={setHoveredNodeId}
              />
            </Suspense>
          )}

          <div className="ontology-stage-legend">
            <span>
              {isDashboardView
                ? lod2dMode
                  ? '타임라인·방어막·계좌·경보 카드나 5층 도형을 클릭하면 우측 인스펙터에 상세 설명과 해결 동선이 열립니다 · 원클릭 3D/4D 전환'
                  : '5층 3D/4D 대시보드 총괄 관제 지도 · 드래그 회전 · 휠 확대 · 4D 시나리오 4종과 2D 보드 동기화'
                : isPaperView
                  ? lod2dMode
                    ? '단계 카드나 2D 박스를 클릭하면 우측에 쉬운 번역과 /paper 바로 이동 버튼이 열립니다 · 상단 버튼으로 3D/4D 지도 전환'
                    : '5층 3D/4D 모의매매 지도 · 드래그 회전 · 휠 확대 · 4D 시나리오 재생 중 단계별 콜아웃 확인'
                  : lens === 'strategy'
                    ? '클러스터 클릭 시 InstancedMesh 펼침 · 전략 클릭 시 L1~L5 관통 경로 강조 · 드래그 회전 · 휠 확대'
                    : '드래그 회전 · Shift+드래그 이동 · 휠 확대 · 노드 클릭 시 1홉 인과 경로·3D 위성 전개'}
            </span>
            <span>읽기 전용 · 주문/변경 API 호출 0건 · 실거래(Plane L) 영구 잠금</span>
          </div>
        </section>

        {/* 우측 Object Explorer 인스펙터 */}
        <aside className="ontology-inspector" aria-label="객체 상세 인스펙터" data-testid="ontology-inspector">
          {isDashboardView ? (
            <DashboardLensInspector
              graph={dashboardGraph}
              selectedNode={selectedNode}
              selectedOverlay={selectedOverlay}
              deckMap={dashboardDeckMap}
              presentationMode={presentationMode}
              is2DView={lod2dMode}
              onNavigate={navigate}
              onSelectNode={setSelectedNodeId}
              onToggleViewMode={to2D => setLod2dMode(to2D)}
            />
          ) : isPaperView ? (
            <PaperLensInspector
              graph={paperGraph}
              selectedNode={selectedNode}
              selectedOverlay={selectedOverlay}
              deckMap={paperDeckMap}
              presentationMode={presentationMode}
              is2DView={lod2dMode}
              onNavigate={navigate}
              onSelectNode={setSelectedNodeId}
              onToggleViewMode={to2D => setLod2dMode(to2D)}
            />
          ) : isStrategyView ? (
            <StrategyLensInspector
              graph={strategyGraph}
              selectedNode={selectedNode}
              selectedOverlay={selectedOverlay}
              deckMap={strategyDeckMap}
              expandedClusters={expandedClusters}
              presentationMode={presentationMode}
              isMicro2D={lod2dMode}
              onNavigate={navigate}
              onToggleCluster={handleToggleCluster}
              onSelectNode={setSelectedNodeId}
              onOpenMicro2D={() => setLod2dMode(true)}
            />
          ) : selectedNode ? (
            <>
              <div className="ontology-inspector-head">
                <div>
                  <span
                    className="ontology-inspector-layer"
                    style={{ color: ONTOLOGY_DECK_MAP.get(selectedNode.layer)?.accent }}
                  >
                    {ONTOLOGY_DECK_MAP.get(selectedNode.layer)?.label}
                  </span>
                  <h2>{selectedNode.label}</h2>
                </div>
                <span className={`ontology-status-chip tone-${selectedOverlay?.tone ?? 'healthy'}`}>
                  {selectedOverlay?.statusBadge ?? '정상'}
                </span>
              </div>

              <p className="ontology-inspector-summary">{selectedNode.summary}</p>

              <div className="ontology-inspector-actions">
                <button
                  type="button"
                  className="ontology-primary-btn"
                  data-testid="ontology-jump-route"
                  onClick={() => navigate(selectedNode.route)}
                >
                  <span>{selectedNode.routeLabel}</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="ontology-btn"
                  onClick={() => {
                    setBlastOriginId(selectedNode.id);
                    handleModeChange('blast');
                  }}
                >
                  <Radar size={13} aria-hidden="true" />
                  <span>영향 반경</span>
                </button>
                <button
                  type="button"
                  className="ontology-btn"
                  onClick={() => {
                    setPathFromId(selectedNode.id);
                    handleModeChange('path');
                  }}
                >
                  <RouteIcon size={13} aria-hidden="true" />
                  <span>경로 출발지</span>
                </button>
              </div>

              {/* 실시간 메트릭 (프레젠테이션 마스킹 적용) */}
              <div className="ontology-metrics-box">
                <h3>실시간 관측 지표</h3>
                <dl className="ontology-metrics-grid">
                  {(selectedOverlay?.metrics ?? []).map(m => (
                    <div key={m.label}>
                      <dt>{m.label}</dt>
                      <dd className={m.tone ? `tone-${m.tone}` : undefined}>{m.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>

              {/* 이중 3D 위성 확장 탭 (실시간 개체 위성 ↔ 아키텍처 모듈 위성) */}
              <div className="ontology-sat-section">
                <div className="ontology-sat-tabs" role="tablist" aria-label="3D 위성 전개 모드">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={satelliteMode === 'live'}
                    className={satelliteMode === 'live' ? 'active' : undefined}
                    data-testid="ontology-sat-tab-live"
                    onClick={() => setSatelliteMode('live')}
                  >
                    실시간 개체 위성
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={satelliteMode === 'architecture'}
                    className={satelliteMode === 'architecture' ? 'active' : undefined}
                    data-testid="ontology-sat-tab-arch"
                    onClick={() => setSatelliteMode('architecture')}
                  >
                    아키텍처 모듈 위성
                  </button>
                </div>
                <ul className="ontology-sat-list" data-testid="ontology-sat-list">
                  {satellites.map(sat => (
                    <li key={sat.id} className={`ontology-sat-card tone-${sat.tone}`}>
                      <div className="ontology-sat-title">
                        <strong>{sat.label}</strong>
                        <span>{sat.sublabel}</span>
                      </div>
                      <p>{sat.detail}</p>
                    </li>
                  ))}
                </ul>
              </div>

              {/* 1홉 인과 관계 링크 목록 */}
              <div className="ontology-relations-box">
                <h3>1홉 연결 관계 ({selectedNeighbors.length})</h3>
                <ul>
                  {selectedNeighbors.map(({ link, outgoing, peer }) => (
                    <li key={link.id}>
                      <button
                        type="button"
                        onClick={() => peer && setSelectedNodeId(peer.id)}
                      >
                        <span className="ontology-rel-chip">{link.relation}</span>
                        <span className="ontology-rel-dir">{outgoing ? '→' : '←'}</span>
                        <strong>{peer?.shortLabel ?? (outgoing ? link.target : link.source)}</strong>
                      </button>
                      <small>{link.summary}</small>
                    </li>
                  ))}
                </ul>
              </div>
            </>
          ) : (
            <div className="ontology-inspector-empty">
              <h2>Object Explorer</h2>
              <p>
                좌측 목록이나 3D 캔버스에서 노드를 선택하면 실시간 상태, 1홉 인과 경로, 이중 3D 위성(실시간 개체 · 아키텍처 모듈) 및 해당 화면 바로가기가 표시됩니다.
              </p>
              <div className="ontology-metrics-box">
                <h3>시스템 라이브 요약</h3>
                <dl className="ontology-metrics-grid">
                  <div>
                    <dt>활성 평면</dt>
                    <dd>{telemetry.activePlaneLabel}</dd>
                  </div>
                  <div>
                    <dt>활성 전략</dt>
                    <dd>{formatOntologyRatio(telemetry.activeStrategyCount, telemetry.totalStrategyCount, presentationMode, '개')}</dd>
                  </div>
                  <div>
                    <dt>보유 종목</dt>
                    <dd>{formatOntologyCount(telemetry.holdingCount, '종목', presentationMode)}</dd>
                  </div>
                  <div>
                    <dt>총 평가자산</dt>
                    <dd>{telemetry.equityDisplay}</dd>
                  </div>
                  <div>
                    <dt>예수금</dt>
                    <dd>{telemetry.cashDisplay}</dd>
                  </div>
                  <div>
                    <dt>평가손익</dt>
                    <dd>{telemetry.pnlDisplay}</dd>
                  </div>
                  <div>
                    <dt>AI 알파(Shadow)</dt>
                    <dd>
                      {telemetry.aux.aiAlpha.available
                        ? formatOntologyCount(telemetry.aux.aiAlpha.scoreCount, '종목', presentationMode)
                        : '대기'}
                    </dd>
                  </div>
                  <div>
                    <dt>전진검증 원장</dt>
                    <dd>
                      {telemetry.aux.forwardPaper.initialized
                        ? formatOntologyCount(telemetry.aux.forwardPaper.observedDays, '일', presentationMode)
                        : '미초기화'}
                    </dd>
                  </div>
                </dl>
              </div>
              <div className="ontology-quick-jumps">
                <button type="button" className="ontology-btn" onClick={() => setSelectedNodeId('risk-guard-latch')}>
                  리스크 한도·손실래치 보기
                </button>
                <button type="button" className="ontology-btn" onClick={() => setSelectedNodeId('gate-plane-l-lock')}>
                  Plane L 영구 잠금 게이트
                </button>
                <button type="button" className="ontology-btn" onClick={() => setSelectedNodeId('portfolio-account')}>
                  포트폴리오 실시간 위성
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
