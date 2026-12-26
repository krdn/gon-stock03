/**
 * gon-stock03 팔란티어 3D/4D 라이브 디지털 트윈 온톨로지 핵심 타입 계약.
 * 100% 프론트엔드 읽기 전용 모듈이며 민감 식별자(계좌번호·브로커ID·요청ID·시크릿)를 포함하지 않는다.
 */

export type OntologyLayerId = 'L5' | 'L4' | 'L3' | 'L2' | 'L1';

/** `/ontology` 시각화 렌즈 모드 (`system`: 시스템 아키텍처, `strategy`: 전략 데이터 흐름). */
export type OntologyLens = 'system' | 'strategy';

/** 전략 렌즈 L3 계통 클러스터 6종 식별자. */
export type StrategyClusterId =
  | 'single'
  | 'portfolio'
  | 'p1'
  | 'preset'
  | 'user'
  | 'signalbook';

/** 전략 렌즈 4D 모드 (`live`: 실시간 신호·포지션 펄스, `timeline`: 최근 5거래일 신호 타임라인). */
export type StrategyFourDMode = 'live' | 'timeline';

/** Semantic LOD 3단계 시각화 모드 (`macro`: 3D 디오라마, `meso`: 직교 CAD 분해, `micro`: 2D SVG 정밀 회로도). */
export type OntologyLodMode = 'macro' | 'meso' | 'micro';

/** 3단계 자동 폴백 렌더링 백엔드 등급 (`WebGPU+TSL → WebGL2+TSL → 2.5D Canvas`). */
export type RendererTier = 'three-webgpu' | 'three-webgl2' | 'fallback-25d';

/** 전략 스튜디오 탐색기 호환성 필터. */
export type StrategyCompatibilityFilter = 'all' | 'demo' | 'kis-paper' | 'daily-only';

/** 전략 스튜디오 탐색기 실행/활성 필터. */
export type StrategyActivityFilter = 'all' | 'active' | 'inactive';

/** 전략 스튜디오 탐색기 통합 필터 상태. */
export interface StrategyFilterState {
  query: string;
  cluster: 'ALL' | StrategyClusterId;
  compatibility: StrategyCompatibilityFilter;
  activity: StrategyActivityFilter;
}

export type OntologyNodeRole =
  | 'ai-quant'
  | 'frontend'
  | 'backend'
  | 'data-ledger'
  | 'hard-gate'
  | 'plane'
  | 'infra';

export type OntologyRelationKind =
  | '시그널'
  | '리스크 검증'
  | '주문 전송'
  | '원장 기록'
  | '게이트 차단'
  | '격리'
  | '복구·대사'
  | '데이터 공급'
  | '지표 산출'
  | '전략 소속'
  | '환경·한도 검증'
  | '실행 경로(표시)';

export type SatelliteMode = 'live' | 'architecture';

export type FourDMode = 'off' | 'day-cycle' | 'kinetic' | 'blast' | 'path';

export type KineticScenarioId =
  | 'unknown-order-halt'
  | 'kis-rate-cooldown'
  | 'plane-l-live-block'
  | 'drawdown-protective-sell';

export type LinkVisibilityTier = 'active' | 'backbone' | 'context';

export type CameraMode = 'perspective' | 'orthographic';

export type RenderQuality = 'high' | 'standard';

export type LiveHealthTone = 'healthy' | 'active' | 'warning' | 'alert' | 'locked';

export interface OntologyDeck {
  id: OntologyLayerId;
  label: string;
  shortLabel: string;
  baseY: number;
  accent: string;
  description: string;
}

export interface OntologyXAxisTick {
  x: number;
  label: string;
  phase: string;
}

export interface ArchitectureModuleSpec {
  id: string;
  label: string;
  modulePath: string;
  invariant: string;
  tone: LiveHealthTone;
}

export interface StrategyLiveBadge {
  label: string;
  tone: LiveHealthTone;
}

export interface StrategyParamItem {
  label: string;
  value: string;
}

export interface StrategyCompatibilityInfo {
  daily: string;
  demo: string;
  kisPaper: string;
  closeOnlyOk: boolean;
  realtimeOk: boolean;
}

export interface StrategyUnavailableBadge {
  id:
    | 'per-strategy-pnl'
    | 'per-strategy-risk-limit'
    | 'cold-start-unified-api'
    | 'saved-strategy-genome-link';
  label: string;
  badge: '미제공';
  reason: string;
}

export interface StrategyThreeLineSummary {
  coreIdea: string;
  buyCondition: string;
  sellAndSafety: string;
  caution: string;
}

export interface StrategyNodeDetail {
  entityKind: 'catalog-single' | 'catalog-portfolio' | 'catalog-p1' | 'preset' | 'user' | 'signalbook' | 'cluster' | 'layer-node';
  displayId: string;
  familyLabel: string;
  clusterId?: StrategyClusterId;
  ruleKind?: string;
  isLiveActive: boolean;
  environmentBadge: string;
  includedInSignalBook: boolean;
  liveBadges: StrategyLiveBadge[];
  parameters: StrategyParamItem[];
  requiredFields: string[];
  indicators: string[];
  universeItems: string[];
  compatibility: StrategyCompatibilityInfo | null;
  threeLines: StrategyThreeLineSummary | null;
  studioRoute: string;
  studioLabel: string;
  easyRoute?: string;
  easyLabel?: string;
  guardrailNotes?: string[];
  unavailableCapabilities: readonly StrategyUnavailableBadge[];
}

export interface OntologyNode {
  id: string;
  label: string;
  shortLabel: string;
  layer: OntologyLayerId;
  role: OntologyNodeRole;
  x: number;
  z: number;
  route: string;
  routeLabel: string;
  summary: string;
  planeTag?: 'R' | 'A' | 'P' | 'L';
  isHardGate?: boolean;
  isLockedPlane?: boolean;
  clusterId?: StrategyClusterId;
  isClusterHub?: boolean;
  isInstancedMember?: boolean;
  clusterMemberCount?: number;
  strategyDetail?: StrategyNodeDetail;
  architectureModules: ArchitectureModuleSpec[];
}

export interface OntologyLink {
  id: string;
  source: string;
  target: string;
  relation: OntologyRelationKind;
  isBackbone: boolean;
  summary: string;
}

export interface OntologySatelliteNode {
  id: string;
  parentId: string;
  mode: SatelliteMode;
  label: string;
  sublabel: string;
  detail: string;
  tone: LiveHealthTone;
  orbitAngle: number;
  orbitRadius: number;
  orbitHeightOffset: number;
}

export interface FourDCalloutPin {
  id: string;
  nodeId: string;
  badge: string;
  title: string;
  tone: 'info' | 'warning' | 'danger' | 'shield' | 'recovery';
}

export interface DayCyclePhase {
  id: string;
  timeLabel: string;
  title: string;
  summary: string;
  startPct: number;
  endPct: number;
  activeNodeIds: string[];
  activeEdgePairs: [string, string][];
  shieldGateIds: string[];
  callouts: FourDCalloutPin[];
}

export interface KineticStage {
  stageIndex: 0 | 1 | 2 | 3;
  stepLabel: string;
  title: string;
  summary: string;
  activeNodeIds: string[];
  wavefrontNodeIds: string[];
  activeEdgePairs: [string, string][];
  shieldGateIds: string[];
  callouts: FourDCalloutPin[];
}

export interface KineticScenario {
  id: KineticScenarioId;
  title: string;
  shortTitle: string;
  triggerSummary: string;
  originNodeId: string;
  blockedByGateIds: string[];
  impactedEdgePairs: [string, string][];
  stages: [KineticStage, KineticStage, KineticStage, KineticStage];
}

export interface BlastRadiusResult {
  originId: string;
  maxDepth: number;
  hopByNodeId: Record<string, number>;
  affectedNodeIds: string[];
  activeLinkIds: string[];
  interceptedGateIds: string[];
  callouts: FourDCalloutPin[];
}

export interface ShortestPathResult {
  fromId: string;
  toId: string;
  found: boolean;
  nodeIds: string[];
  linkIds: string[];
  hops: number;
}

export interface LiveMetricItem {
  label: string;
  value: string;
  tone?: LiveHealthTone;
}

export interface LiveNodeOverlay {
  nodeId: string;
  tone: LiveHealthTone;
  statusBadge: string;
  pulseIntensity: number;
  shieldFlare: boolean;
  metrics: LiveMetricItem[];
}

export interface LedgerStatusCounts {
  available: boolean;
  total: number;
  sending: number;
  accepted: number;
  unknown: number;
  rejected: number;
  partial: number;
  filled: number;
  cancelled: number;
}

export interface AiAlphaSummary {
  available: boolean;
  shadowOnly: boolean;
  holdoutSealed: boolean;
  asOfDate: string | null;
  scoreCount: number;
  regimeLabel: string | null;
}

export interface ForwardPaperSummary {
  available: boolean;
  initialized: boolean;
  hashChainValid: boolean | null;
  corpActionPendingCount: number;
  observedDays: number;
}

export interface TradingSettingsSummary {
  available: boolean;
  hasActiveStrategyContract: boolean;
  activeStrategyId: string | null;
  activeMaxOrderAmount: number | null;
  activeSellPolicy: string | null;
  hasDraftStrategyPlan: boolean;
  usageAttempts: number | null;
  usageAmount: number | null;
}

export interface LiveAuxiliaryData {
  fetchedAt: string | null;
  ledger: LedgerStatusCounts;
  aiAlpha: AiAlphaSummary;
  forwardPaper: ForwardPaperSummary;
  tradingSettings: TradingSettingsSummary;
}

export interface StrategyTimelineSignal {
  id: string;
  day: string;
  source: 'user_strategy' | 'signalbook' | 'autopilot_event';
  nodeId: string;
  clusterId: StrategyClusterId;
  strategyLabel: string;
  signalLabel: string;
  statusLabel: string;
  tone: LiveHealthTone;
  detail: string;
}

export interface StrategyTimelineDay {
  day: string;
  shortLabel: string;
  isEmpty: boolean;
  signals: StrategyTimelineSignal[];
  activeNodeIds: string[];
}

export interface StrategyClusterMeta {
  id: StrategyClusterId;
  hubNodeId: string;
  label: string;
  shortLabel: string;
  memberCount: number;
  activeCount: number;
  description: string;
}

export interface StrategyThroughPath {
  nodeIds: string[];
  linkIds: string[];
  callouts: FourDCalloutPin[];
}

export interface StrategyLensGraph {
  decks: readonly OntologyDeck[];
  xAxisTicks: readonly OntologyXAxisTick[];
  nodes: OntologyNode[];
  links: OntologyLink[];
  nodeOverlays: Record<string, LiveNodeOverlay>;
  clusters: StrategyClusterMeta[];
  selectedThroughPath: StrategyThroughPath;
  timelineDays: StrategyTimelineDay[];
  livePulseNodeIds: string[];
  /** 구조 토폴로지 불변성 시그니처 (PM-03: 3초 폴링 재빌드 방지 검증용). */
  topologyKey?: string;
  counts: {
    staticSingle: number;
    staticPortfolio: number;
    staticP1Ensemble: number;
    staticTotal: number;
    beginnerPresets: number;
    savedUserTotal: number;
    savedUserShown: number;
    savedUserActive: number;
    signalBookFamilies: number;
    signalBookActiveFamilies: number;
  };
}

export interface LiveSatelliteItem {
  id: string;
  label: string;
  sublabel: string;
  detail: string;
  tone: LiveHealthTone;
}

export interface LiveTelemetrySummary {
  activePlaneId: 'plane-a-demo' | 'plane-p-paper';
  activePlaneLabel: string;
  armed: boolean;
  halted: boolean;
  unresolvedCount: number;
  executionBuyHaltLocked: boolean;
  lossLatchLocked: boolean;
  protectiveOnlyLatch: boolean;
  foreignOrderBuyBlocked: boolean;
  realtimePhase: string;
  activeStrategyCount: number;
  totalStrategyCount: number;
  holdingCount: number;
  cashDisplay: string;
  equityDisplay: string;
  settlementCashDisplay: string;
  nextDayCashDisplay: string;
  pnlDisplay: string;
  nodeOverlays: Record<string, LiveNodeOverlay>;
  liveSatellitesByNodeId: Record<string, LiveSatelliteItem[]>;
  aux: LiveAuxiliaryData;
}
