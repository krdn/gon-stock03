/**
 * gon-stock03 팔란티어 3D/4D 라이브 디지털 트윈 온톨로지 핵심 타입 계약.
 * 100% 프론트엔드 읽기 전용 모듈이며 민감 식별자(계좌번호·브로커ID·요청ID·시크릿)를 포함하지 않는다.
 */

export type OntologyLayerId = 'L5' | 'L4' | 'L3' | 'L2' | 'L1';

/** `/ontology` 시각화 렌즈 모드 (`system`: 시스템 아키텍처, `strategy`: 전략 데이터 흐름, `paper`: KIS 모의매매 초보자 사용법, `dashboard`: 대시보드 총괄 관제). */
export type OntologyLens = 'system' | 'strategy' | 'paper' | 'dashboard';

/** 대시보드 총괄 관제 렌즈 4D 가상 운용·방어 시나리오 4종 식별자. */
export type DashboardScenarioId =
  | 'normal-day-cycle'
  | 'ws-disconnect-block'
  | 'unknown-order-buy-halt'
  | 'daily-loss-protective-sell';

/** 대시보드 총괄 관제 렌즈 4D 제어 모드 (`live`: 실시간 총괄 관제, `scenario`: 4종 가상 시나리오 재생). */
export type DashboardFourDMode = 'live' | 'scenario';

/** 하루 자동매매 6단계 운용 타임라인 식별자. */
export type DashboardTimelineStageId =
  | 'preopen-arm'
  | 'open-eval'
  | 'intraday-gates'
  | 'close-reconcile'
  | 'online-backup'
  | 'alpha-scoring';

/** 5중 안전 방어막(Hard Gate Shield) 식별자. */
export type DashboardShieldId =
  | 'kill-switch'
  | 'execution-buy-halt'
  | 'protective-only-latch'
  | 'foreign-order-block'
  | 'ws-rest-reconcile';

/** KIS 모의매매 사용법 렌즈 4D 가상 상황 시나리오 4종 식별자. */
export type PaperScenarioId =
  | 'autopilot-first-buy'
  | 'profit-chandelier-exit'
  | 'manual-order-11-gates'
  | 'unknown-halt-recovery';

/** KIS 모의매매 사용법 렌즈 4D 제어 모드 (`live`: 실시간 막힘 진단, `scenario`: 4종 가상 상황 재생). */
export type PaperFourDMode = 'live' | 'scenario';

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
  paperDetail?: PaperNodeDetail;
  dashboardDetail?: DashboardNodeDetail;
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
  /** 원장 조회 상태 (`idle`: 초기 대기, `ready`: 수신 완료, `error`: 조회 실패). */
  status?: 'idle' | 'ready' | 'error';
  total: number;
  sending: number;
  accepted: number;
  unknown: number;
  rejected: number;
  partial: number;
  filled: number;
  cancelled: number;
  hasMinimumRun?: boolean;
  /** 1회 승인 계약 활성 시 승인 수량 상한(민감 ID 미포함). */
  minimumRunMaxQty?: number | null;
  /** 잔량 취소 가능 대상(`cancellation.candidate`) 존재 여부(민감 ID 미포함). */
  hasCancelCandidate?: boolean;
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
  hasActiveOnceContract?: boolean;
  /** 활성 1회 승인 계약(`active.kind === 'once'`)의 승인 수량 상한(민감 ID 미포함). */
  onceMaxQty?: number | null;
  cancelProbeEnabled?: boolean;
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

/** 모의매매 사용법 렌즈 노드 초보자 상세 메타데이터. */
export interface PaperNodeDetail {
  stepNumber: 1 | 2 | 3 | 4 | 5;
  stepTitle: string;
  track?: 'common' | 'track-a' | 'track-b' | 'conflict' | 'safety';
  uiTerm: string;
  plainTranslation: string;
  howToSteps: readonly string[];
  paperAnchorHref: string;
  paperAnchorLabel: string;
  secondaryHref?: string;
  secondaryLabel?: string;
  cautionNote?: string;
}

/** 모의매매 사용법 5단계 중 1개 단계의 실시간 진단 요약. */
export interface PaperStepDiagnosis {
  layer: OntologyLayerId;
  stepNumber: 1 | 2 | 3 | 4 | 5;
  title: string;
  subtitle: string;
  primaryNodeId: string;
  uiTerm: string;
  plainTranslation: string;
  tone: LiveHealthTone;
  statusBadge: string;
  nowSummary: string;
  nextActionLabel: string;
  nextActionHref: string;
  highlights: readonly LiveMetricItem[];
}

/** 모의매매 사용법 4D 가상 상황 시나리오 단계 1건. */
export interface PaperScenarioStage {
  stageIndex: 0 | 1 | 2 | 3;
  stepLabel: string;
  title: string;
  beginnerNarrative: string;
  activeNodeIds: readonly string[];
  wavefrontNodeIds: readonly string[];
  activeEdgePairs: readonly [string, string][];
  shieldGateIds: readonly string[];
  callouts: readonly FourDCalloutPin[];
  actionLabel: string;
  actionHref: string;
}

/** 모의매매 사용법 4D 가상 상황 시나리오 1건. */
export interface PaperScenario {
  id: PaperScenarioId;
  shortTitle: string;
  title: string;
  summary: string;
  trackBadge: string;
  stages: readonly [PaperScenarioStage, PaperScenarioStage, PaperScenarioStage, PaperScenarioStage];
}

/** 모의매매 3중 안전 한도 요약 (발표 모드 마스킹 적용). */
export interface PaperTripleSafetyLimits {
  globalMaxOrder: string;
  globalMaxPosition: string;
  globalDailyLoss: string;
  autopilotMaxOrder: string;
  autopilotMaxPosition: string;
  autopilotDailyLoss: string;
  autopilotExecutionModeLabel: string;
  manualMaxQty: string;
  manualMaxQtyRaw: number | null;
  /** 원장 및 1회 승인 상한까지 확인되어 적용 수량 한도가 확정되었는지 여부. */
  manualLimitConfirmed: boolean;
  hasMinimumRun: boolean;
  cancelProbeEnabled: boolean;
  hasCancelCandidate: boolean;
}

/** 실시간 소켓 점유 및 자동↔수동 충돌 진단 요약. */
export interface PaperSocketConflictView {
  conflictActive: boolean;
  owner: 'manual' | 'morning' | 'autopilot' | 'none';
  ownerLabel: string;
  hudPillText: string;
  badgeText: string;
  explanation: string;
  actionLabel: string;
  actionHref: string;
}

/** `/paper` 순수 판정 SSOT 헬퍼에서 파생한 실시간 진단 종합 모델. */
export interface PaperLiveDiagnosis {
  headlineTone: LiveHealthTone;
  headlineBadge: string;
  headlineNow: string;
  headlineNextLabel: string;
  headlineNextHref: string;
  hasAutopilotSnapshot: boolean;
  armStatusLabel: string;
  newBuyStatusLabel: string;
  /** 신규 자동 매수 가능 여부의 UI 강조 톤(`paperDiagnostics` ↔ `paperGraphBuilder` SSOT). */
  newBuyStatusTone: LiveHealthTone;
  /** `armed && live_paper && phase === 'live_ws' && wsMode === 'live_ws'`이며 차단·보류가 모두 없을 때만 true. */
  newBuyAllowedNow: boolean;
  accountState: 'offline' | 'unqueried' | 'failed' | 'queried';
  accountBalanceUnqueried: boolean;
  paperOrdersUnqueried: boolean;
  ledgerStatus: 'idle' | 'ready' | 'error';
  hudEquityDisplay: string;
  hudCashDisplay: string;
  accountFreshnessLabel: string;
  accountFreshnessTone: LiveHealthTone;
  phaseLabel: string;
  phaseTone: LiveHealthTone;
  wsModeLabel: string;
  wsModeTone: LiveHealthTone;
  executionModeLabel: string;
  socketConflict: PaperSocketConflictView;
  armBlocks: readonly {
    id: string;
    reason: string;
    actionLabel?: string;
    actionHref?: string;
  }[];
  /** 서버 상태 기준 독립 차단 게이트 사유 목록(주문 폼 입력 전에도 확정 가능). */
  manualBlockingGates: readonly string[];
  /** 주문 폼 입력(시세·일봉 조회·호가·수량) 의존 게이트 안내 문구. */
  manualFormCheckNote: string;
  tripleLimits: PaperTripleSafetyLimits;
  haltGuidanceItems: readonly {
    id: string;
    title: string;
    description: string;
    active: boolean;
    /** 과거 해소된 직전 정지 이력 여부(현재 활성 차단과 구분). */
    isLastHistory: boolean;
    /** 현재 정지 항목 판정 상태: 작동 중(active), 직전 정지 이력(history), 감시 중(monitoring), 오프라인·미연결 확인 대기(pending). */
    status: 'active' | 'history' | 'monitoring' | 'pending';
    actionLabel: string;
    actionHref: string;
  }[];
  /** 5종 자동 정지와 분리된 매수 차단·보류 래치 목록(`lossLatch`·`executionBuyHalt`·`foreignOrderBuyBlocked` 등). */
  buyBlockLatches: readonly {
    id: string;
    title: string;
    description: string;
    active: boolean;
    /** 현재 래치 판정 상태: 작동 중(active), 정상(ok), 스냅샷·서버 미연결 확인 대기(pending). */
    status: 'active' | 'ok' | 'pending';
    tone: LiveHealthTone;
  }[];
  activeLatchBadges: readonly { label: string; tone: LiveHealthTone }[];
  todayOrdersSummaryLabel: string;
  ledgerSummaryLabel: string;
  holdingsSummaryLabel: string;
  holdingPreviews: readonly { label: string; qtyText: string }[];
  strategyPreviewLabel: string;
  steps: readonly PaperStepDiagnosis[];
}

/** 모의매매 사용법 렌즈 5층 그래프·진단·4D 시나리오 결합 모델. */
export interface PaperLensGraph {
  decks: readonly OntologyDeck[];
  xAxisTicks: readonly OntologyXAxisTick[];
  nodes: OntologyNode[];
  links: OntologyLink[];
  nodeOverlays: Record<string, LiveNodeOverlay>;
  diagnosis: PaperLiveDiagnosis;
  scenarios: readonly PaperScenario[];
  /** 구조 토폴로지 불변성 시그니처 (PM-03: 3초 폴링 재빌드 방지 검증용). */
  topologyKey: string;
}

/** 대시보드 총괄 관제 렌즈 노드 상세 메타데이터. */
export interface DashboardNodeDetail {
  tierNumber: 1 | 2 | 3 | 4 | 5;
  tierTitle: string;
  category: 'timeline' | 'shield' | 'account' | 'alert' | 'infra';
  uiTerm: string;
  plainTranslation: string;
  checkSteps: readonly string[];
  actionHref: string;
  actionLabel: string;
  secondaryHref?: string;
  secondaryLabel?: string;
  cautionNote?: string;
}

/** 하루 자동매매 6단계 운용 타임라인 항목 1건. */
export interface DashboardTimelineStage {
  id: DashboardTimelineStageId;
  stepNumber: 1 | 2 | 3 | 4 | 5 | 6;
  timeLabel: string;
  title: string;
  shortTitle: string;
  summary: string;
  status: 'active' | 'done' | 'upcoming' | 'blocked' | 'offline';
  statusLabel: string;
  tone: LiveHealthTone;
  nodeId: string;
  actionLabel: string;
  actionHref: string;
}

/** 5중 안전 방어막(Hard Gate Shield) 실시간 상태 1건. */
export interface DashboardShieldStatus {
  id: DashboardShieldId;
  title: string;
  codeName: string;
  status: 'open' | 'locked' | 'standby' | 'offline';
  statusBadge: string;
  tone: LiveHealthTone;
  plainExplanation: string;
  resolutionGuide: string;
  actionLabel: string;
  actionHref: string;
  nodeId: string;
}

/** 반복 경보 인과 압축 카드 1건 (`[원인 클러스터(×N) → 자동 방어 결과 → 권장 확인 행동 1가지]`). */
export interface DashboardAlertCauseCard {
  id: string;
  causeCluster: string;
  repeatCount: number;
  repeatBadge: string;
  level: 'error' | 'warning';
  levelLabel: '오류' | '경고';
  envLabel: string;
  autoDefenseResult: string;
  recommendedAction: string;
  actionLabel: string;
  actionHref: string;
  nodeId: string;
}

/** KIS 모의 계좌 전용 요약 (미조회 시 DEMO 폴백 절대 금지). */
export interface DashboardKisAccountSummary {
  accountState: 'offline' | 'unqueried' | 'failed' | 'queried';
  statusBadge: string;
  tone: LiveHealthTone;
  totalReturnPctDisplay: string;
  dailyPnlDisplay: string;
  equityDisplay: string;
  cashDisplay: string;
  pendingOrdersDisplay: string;
  unresolvedOrdersDisplay: string;
  holdingsCountDisplay: string;
  freshnessNote: string;
  actionLabel: string;
  actionHref: string;
}

/** DEMO 합성 계좌 전용 요약 (KIS 모의 계좌와 데이터·시각 엄격 분리). */
export interface DashboardDemoAccountSummary {
  statusBadge: string;
  tone: LiveHealthTone;
  equityDisplay: string;
  pnlDisplay: string;
  cashDisplay: string;
  pendingOrdersDisplay: string;
  activeStrategiesDisplay: string;
  holdingsCountDisplay: string;
  actionLabel: string;
  actionHref: string;
}

/** 대시보드 총괄 관제 렌즈 4D 가상 시나리오 단계 1건. */
export interface DashboardScenarioStage {
  stageIndex: 0 | 1 | 2 | 3;
  stepLabel: string;
  title: string;
  narrative: string;
  activeNodeIds: readonly string[];
  wavefrontNodeIds: readonly string[];
  activeEdgePairs: readonly [string, string][];
  shieldGateIds: readonly string[];
  callouts: readonly FourDCalloutPin[];
  actionLabel: string;
  actionHref: string;
}

/** 대시보드 총괄 관제 렌즈 4D 가상 시나리오 1건. */
export interface DashboardScenario {
  id: DashboardScenarioId;
  shortTitle: string;
  title: string;
  summary: string;
  categoryBadge: string;
  stages: readonly [
    DashboardScenarioStage,
    DashboardScenarioStage,
    DashboardScenarioStage,
    DashboardScenarioStage,
  ];
}

/** 대시보드 총괄 관제 실시간 진단 종합 모델 (SSOT 직접 파생 · 오프라인 Fail-Closed · 발표 마스킹). */
export interface DashboardLiveDiagnosis {
  offline: boolean;
  hasAutopilotSnapshot: boolean;
  headlineTone: LiveHealthTone;
  headlineBadge: string;
  headlineNow: string;
  headlineNextLabel: string;
  headlineNextHref: string;
  /** 현재 운용 단계 한 줄 쉬운 번역 배지. */
  phasePlainBadge: string;
  phasePlainTone: LiveHealthTone;
  phaseLabel: string;
  wsModeLabel: string;
  executionModeLabel: string;
  armStatusLabel: string;
  newBuyStatusLabel: string;
  newBuyStatusTone: LiveHealthTone;
  newBuyAllowedNow: boolean;
  /** HUD 상단 요약 배지 문구 (오프라인 시 '확인 대기 (오프라인)' 통일). */
  hudShieldBadge: string;
  hudShieldTone: LiveHealthTone;
  hudAccountBadge: string;
  timelineStages: readonly DashboardTimelineStage[];
  activeTimelineStageId: DashboardTimelineStageId | null;
  shields: readonly DashboardShieldStatus[];
  lockedShieldCount: number;
  /** 잠금(locked)은 아니지만 시세·원장·스냅샷·수동 단절 등으로 확인이 필요한 경고 대기 방어막 수. */
  warningShieldCount: number;
  kisAccount: DashboardKisAccountSummary;
  demoAccount: DashboardDemoAccountSummary;
  alertCards: readonly DashboardAlertCauseCard[];
  totalImportantEventCount: number;
  /** 중복 압축 후 전체 고유 원인 건수(표시 상한 6건 절단 전 원본 개수). */
  totalUniqueCauseCount: number;
  alertSummaryBadge: string;
  alertSummaryTone: LiveHealthTone;
  alertEmptyMessage: string;
  alertingChannelNote: string;
}

/** 대시보드 총괄 관제 렌즈 5층 그래프·실시간 진단·4D 시나리오 결합 모델. */
export interface DashboardLensGraph {
  decks: readonly OntologyDeck[];
  xAxisTicks: readonly OntologyXAxisTick[];
  nodes: OntologyNode[];
  links: OntologyLink[];
  nodeOverlays: Record<string, LiveNodeOverlay>;
  diagnosis: DashboardLiveDiagnosis;
  scenarios: readonly DashboardScenario[];
  /** 구조 토폴로지 불변성 시그니처 (PM-03: 3초 폴링 재빌드 방지 검증용). */
  topologyKey: string;
}
