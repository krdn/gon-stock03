/**
 * gon-stock03 팔란티어 3D/4D 라이브 디지털 트윈 온톨로지 핵심 타입 계약.
 * 100% 프론트엔드 읽기 전용 모듈이며 민감 식별자(계좌번호·브로커ID·요청ID·시크릿)를 포함하지 않는다.
 */

export type OntologyLayerId = 'L5' | 'L4' | 'L3' | 'L2' | 'L1';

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
  | '복구·대사';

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

export interface LiveAuxiliaryData {
  fetchedAt: string | null;
  ledger: LedgerStatusCounts;
  aiAlpha: AiAlphaSummary;
  forwardPaper: ForwardPaperSummary;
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
