/**
 * `/ontology?lens=paper` 5층 모의매매 초보자 사용법 그래프 빌더 & 4D 시나리오 해석기.
 *
 * - 비활성 렌즈(`lens !== 'paper'`)에서는 `buildPaperLensGraphIfActive()`가 즉시 `null`을 반환해
 *   `system`·`strategy` 렌즈의 성능과 `computeTopologyKey` 안정성에 0 영향을 보장한다.
 * - PM-03 불변식: `PAPER_LENS_NODES`·`PAPER_LENS_LINKS`는 정적 불변 참조를 유지하고
 *   `topologyKey`가 3초 폴링에서 변하지 않도록 보장해 불필요한 3D 지오메트리 재빌드를 차단한다.
 * - Major 1: KIS 계좌 미조회/실패 시 DEMO 보유/잔고를 절대 혼입하지 않고 원장 대기·실패를 0건과 구분한다.
 */
import { AUTOPILOT_LEDGER_BUY_CAP } from '../../../shared/paper-autopilot';
import { readAutopilotSnapshot } from '../../components/paper-autopilot-helpers';
import { resolveEdgePairIds } from '../graphEngine';
import {
  formatOntologyCount,
  formatOntologyHoldingLabel,
  formatOntologyRatio,
  formatOntologyStrategyLabel,
  formatOntologyWon,
  type OntologyWorkbenchSlice,
} from '../liveAdapter';
import { computeTopologyKey } from '../renderers/topologyKey';
import type {
  FourDCalloutPin,
  LiveAuxiliaryData,
  LiveNodeOverlay,
  OntologyLens,
  OntologyLink,
  OntologyNode,
  PaperLensGraph,
  PaperScenario,
  PaperScenarioId,
  PaperScenarioStage,
} from '../types';
import {
  PAPER_LENS_DECKS,
  PAPER_LENS_LINKS,
  PAPER_LENS_NODES,
  PAPER_LENS_X_AXIS_TICKS,
  PAPER_SCENARIOS,
} from './paperCatalog';
import { derivePaperLiveDiagnosis } from './paperDiagnostics';

export interface BuildPaperLensOptions {
  selectedNodeId: string | null;
  presentationMode: boolean;
}

const STATIC_PAPER_NODES: OntologyNode[] = [...PAPER_LENS_NODES];
const STATIC_PAPER_LINKS: OntologyLink[] = [...PAPER_LENS_LINKS];
const STATIC_PAPER_TOPOLOGY_KEY = computeTopologyKey(
  STATIC_PAPER_NODES,
  STATIC_PAPER_LINKS,
  PAPER_LENS_DECKS,
  PAPER_LENS_X_AXIS_TICKS,
  1.0,
);

/** 4종 4D 가상 상황 시나리오의 현재 단계·활성 노드·실존 링크 ID·콜아웃을 계산한다. */
export function resolvePaperScenarioState(
  scenarioId: PaperScenarioId,
  stageIndex: number,
): {
  scenario: PaperScenario;
  stage: PaperScenarioStage;
  stageIndex: 0 | 1 | 2 | 3;
  activeNodeIds: string[];
  activeLinkIds: string[];
  wavefrontNodeIds: string[];
  shieldGateIds: string[];
  callouts: FourDCalloutPin[];
} {
  const scenario = PAPER_SCENARIOS.find(s => s.id === scenarioId) ?? PAPER_SCENARIOS[0];
  const clamped = Math.max(0, Math.min(3, Math.floor(Number.isFinite(stageIndex) ? stageIndex : 0))) as
    | 0
    | 1
    | 2
    | 3;
  const stage = scenario.stages[clamped];
  const activeLinkIds = resolveEdgePairIds(
    stage.activeEdgePairs as [string, string][],
    STATIC_PAPER_LINKS,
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

/** 모의매매 사용법 렌즈 5층 그래프·실시간 노드 오버레이·SSOT 막힘 진단을 생성한다. */
export function buildPaperLensGraph(
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  options: BuildPaperLensOptions,
): PaperLensGraph {
  const { presentationMode } = options;
  const { state, connection, performanceSummary } = slice;
  const liveAvailable = slice.available;
  const rawAutopilot = slice.autopilot ?? readAutopilotSnapshot(state);
  const autopilot = liveAvailable ? rawAutopilot : null;
  const paperRisk = liveAvailable ? slice.paperRisk : undefined;
  const diagnosis = derivePaperLiveDiagnosis(slice, aux, presentationMode);

  const hasKisCredentials = autopilot ? autopilot.session.hasKisCredentials : connection.configured;
  const ledgerStatus = diagnosis.ledgerStatus;
  const unresolvedCount = liveAvailable
    ? (paperRisk?.unresolvedCount ??
      (ledgerStatus === 'ready' ? aux.ledger.sending + aux.ledger.unknown : 0))
    : 0;
  const halted = liveAvailable && state.risk.halted === true;
  const lossLatchLocked = liveAvailable && autopilot?.lossLatch.locked === true;
  const stateExt = state as typeof state & {
    executionBuyHalt?: { locked?: boolean };
    foreignOrderBuyBlocked?: boolean;
    protectiveOnlyLatch?: boolean;
  };
  const executionBuyHaltLocked =
    liveAvailable && (slice.executionBuyHaltLocked ?? stateExt.executionBuyHalt?.locked === true);
  const foreignOrderBuyBlocked =
    liveAvailable && (slice.foreignOrderBuyBlocked ?? stateExt.foreignOrderBuyBlocked === true);
  const protectiveOnlyLatch =
    liveAvailable &&
    (slice.protectiveOnlyLatch ?? (stateExt.protectiveOnlyLatch === true || autopilot?.protectiveOnlyLatch === true));
  const calendarStale = liveAvailable && autopilot?.calendarFresh === false;
  const baselineUnverified = liveAvailable && autopilot?.baselineUnverified === true;
  const wsModeRaw = autopilot?.wsMode as string | undefined;
  const isDefenseRestWsMode =
    liveAvailable && (wsModeRaw === 'defense_only_rest' || wsModeRaw === 'rest_fallback');
  const phaseProtectiveOrDefense =
    liveAvailable &&
    (autopilot?.phase === 'protective_only' || autopilot?.phase === 'defense_only_rest' || isDefenseRestWsMode);
  const activeAuthOrReconcileHalt =
    liveAvailable &&
    autopilot?.phase === 'halted' &&
    (autopilot.haltReason === 'auth_failed' || autopilot.haltReason === 'reconcile_failed');
  const ledgerOrderCount = autopilot?.effectiveLimits.ledgerOrderCount ?? 0;
  const ledgerBuyFlagFalse = liveAvailable && autopilot?.effectiveLimits.ledgerBuyAllowed === false;
  const hasSpecificBuyBlockOrDefer =
    halted ||
    unresolvedCount > 0 ||
    executionBuyHaltLocked ||
    foreignOrderBuyBlocked ||
    lossLatchLocked ||
    autopilot?.phase === 'halted' ||
    baselineUnverified ||
    protectiveOnlyLatch ||
    phaseProtectiveOrDefense;
  const ledgerBuySlotFull = ledgerBuyFlagFalse && ledgerOrderCount >= AUTOPILOT_LEDGER_BUY_CAP;
  const ledgerBuyServerGate = ledgerBuyFlagFalse && !ledgerBuySlotFull && !hasSpecificBuyBlockOrDefer;
  const anyHardHalt =
    liveAvailable &&
    (halted ||
      unresolvedCount > 0 ||
      lossLatchLocked ||
      executionBuyHaltLocked ||
      ledgerBuySlotFull ||
      activeAuthOrReconcileHalt ||
      calendarStale);
  const anySoftRestrict =
    liveAvailable &&
    !anyHardHalt &&
    (foreignOrderBuyBlocked || protectiveOnlyLatch || baselineUnverified || phaseProtectiveOrDefense || ledgerBuyServerGate);

  const activeStrategies = state.strategies.filter(s => s.active);
  const leadStrategyName =
    state.strategies.length > 0
      ? formatOntologyStrategyLabel(state.strategies[0].name, 0, presentationMode)
      : presentationMode
        ? '전략 비공개'
        : '등록 전략 없음';

  // Major 1: KIS 계좌 보유만 사용(DEMO state.positions 절대 혼입 금지)
  const kisPositions = connection.balance?.positions ?? [];
  const leadHoldingName =
    diagnosis.accountState !== 'queried'
      ? diagnosis.accountFreshnessLabel
      : kisPositions.length > 0
        ? formatOntologyHoldingLabel(kisPositions[0].name, 0, presentationMode)
        : presentationMode
          ? '보유 종목 비공개'
          : '보유 종목 없음 (실제 0종목)';

  const pnlRaw =
    diagnosis.accountState === 'queried' &&
    performanceSummary?.totalPnlWon !== null &&
    performanceSummary?.totalPnlWon !== undefined
      ? performanceSummary.totalPnlWon
      : null;

  const cancelBoundaryBadge = diagnosis.tripleLimits.cancelProbeEnabled
    ? diagnosis.tripleLimits.hasCancelCandidate
      ? '검증·취소 대상 감지'
      : '검증 승인 있음'
    : 'VTS 409 미지원';
  const cancelBoundaryMetric = diagnosis.tripleLimits.cancelProbeEnabled
    ? diagnosis.tripleLimits.hasCancelCandidate
      ? '검증 승인·취소 가능 대상 감지 · 유효시간은 취소 구역(#paper-cancel)에서 확인'
      : '검증 승인 있음 · 취소 가능 대상·유효시간은 취소 구역(#paper-cancel)에서 확인'
    : '미활성 (일반 모의 모드)';

  const nodeOverlays: Record<string, LiveNodeOverlay> = {
    'pl-kis-credentials': {
      nodeId: 'pl-kis-credentials',
      tone: hasKisCredentials ? 'active' : 'warning',
      statusBadge: hasKisCredentials ? '모의 키 등록됨' : '모의 키 미등록',
      pulseIntensity: hasKisCredentials ? 0.55 : 0.75,
      shieldFlare: false,
      metrics: [
        { label: '자격증명', value: hasKisCredentials ? 'KIS 모의 등록됨' : '미등록 (/settings 필요)', tone: hasKisCredentials ? 'active' : 'warning' },
        { label: '연결 상태', value: connection.connected ? '연결 확인됨' : '미조회·대기' },
      ],
    },
    'pl-account-freshness': {
      nodeId: 'pl-account-freshness',
      tone: diagnosis.accountState === 'unqueried' ? 'healthy' : diagnosis.accountFreshnessTone,
      statusBadge: diagnosis.accountFreshnessLabel,
      pulseIntensity: diagnosis.accountState === 'failed' ? 0.85 : diagnosis.accountState === 'unqueried' ? 0.45 : 0.6,
      shieldFlare: diagnosis.accountState === 'failed',
      metrics: [
        { label: 'KIS 잔고 상태', value: diagnosis.accountFreshnessLabel, tone: diagnosis.accountFreshnessTone },
        { label: 'KIS 모의 예수금', value: diagnosis.hudCashDisplay },
        { label: 'KIS 총 평가자산', value: diagnosis.hudEquityDisplay },
      ],
    },
    'pl-market-quote': {
      nodeId: 'pl-market-quote',
      tone: 'healthy',
      statusBadge: '주문 폼 시세 조회',
      pulseIntensity: 0.35,
      shieldFlare: false,
      metrics: [
        { label: '종목 입력', value: '6자리 코드 · 빠른 칩 선택' },
        { label: '최종 확인 시점', value: '/paper 주문 폼 입력 시 현재가·호가단위 확인' },
      ],
    },
    'pl-global-risk': {
      nodeId: 'pl-global-risk',
      tone: !liveAvailable ? 'warning' : halted ? 'alert' : 'locked',
      statusBadge: !liveAvailable ? '확인 대기 (오프라인)' : halted ? '긴급정지 ON' : '1차 안전 울타리',
      pulseIntensity: halted ? 0.95 : 0.5,
      shieldFlare: halted,
      metrics: [
        { label: '전역 1회 한도', value: diagnosis.tripleLimits.globalMaxOrder },
        { label: '전역 종목 한도', value: diagnosis.tripleLimits.globalMaxPosition },
        { label: '전역 일손실 한도', value: diagnosis.tripleLimits.globalDailyLoss },
      ],
    },
    'pl-autopilot-limits': {
      nodeId: 'pl-autopilot-limits',
      tone: !liveAvailable
        ? 'warning'
        : lossLatchLocked
          ? 'alert'
          : !diagnosis.hasAutopilotSnapshot
            ? 'warning'
            : 'locked',
      statusBadge: !liveAvailable
        ? '확인 대기 (오프라인)'
        : lossLatchLocked
          ? '손실 한도 잠금'
          : !diagnosis.hasAutopilotSnapshot
            ? '미연결 · 확인 대기'
            : 'min(전역, 자율) 적용',
      pulseIntensity: lossLatchLocked ? 0.9 : 0.55,
      shieldFlare: lossLatchLocked,
      metrics: [
        { label: '자율 실효 1회', value: diagnosis.tripleLimits.autopilotMaxOrder, tone: diagnosis.hasAutopilotSnapshot ? 'active' : 'warning' },
        { label: '자율 실효 종목', value: diagnosis.tripleLimits.autopilotMaxPosition },
        { label: '자율 실효 일손실', value: diagnosis.tripleLimits.autopilotDailyLoss },
      ],
    },
    'pl-signalbook-prep': {
      nodeId: 'pl-signalbook-prep',
      tone: autopilot?.signalBook && autopilot.signalBook.candidates.length > 0 ? 'active' : 'healthy',
      statusBadge: !diagnosis.hasAutopilotSnapshot
        ? '미연결 · 확인 대기'
        : autopilot?.signalBook
          ? `후보 ${formatOntologyCount(autopilot.signalBook.candidates.length, '종목', presentationMode)}`
          : presentationMode
            ? '후보 비공개'
            : '후보 큐 대기',
      pulseIntensity: 0.45,
      shieldFlare: false,
      metrics: [
        {
          label: '후보 종목',
          value: !diagnosis.hasAutopilotSnapshot
            ? '미연결 · 확인 대기'
            : autopilot?.signalBook
              ? formatOntologyCount(autopilot.signalBook.candidates.length, '종목', presentationMode)
              : presentationMode
                ? '••종목'
                : '미생성',
        },
        {
          label: '저장 전략',
          value: `${formatOntologyRatio(activeStrategies.length, state.strategies.length, presentationMode, '개')} · ${leadStrategyName}`,
        },
      ],
    },
    'pl-manual-qty-limit': {
      nodeId: 'pl-manual-qty-limit',
      tone: diagnosis.tripleLimits.manualLimitConfirmed ? 'healthy' : 'warning',
      statusBadge: diagnosis.tripleLimits.manualLimitConfirmed
        ? `적용 한도 ${diagnosis.tripleLimits.manualMaxQty}`
        : '한도 확인 대기 (원장 필요)',
      pulseIntensity: 0.4,
      shieldFlare: false,
      metrics: [
        {
          label: diagnosis.tripleLimits.manualLimitConfirmed ? '적용 수량 상한' : '수동 수량 한도 상태',
          value: diagnosis.tripleLimits.manualMaxQty,
          tone: diagnosis.tripleLimits.manualLimitConfirmed ? undefined : 'warning',
        },
        {
          label: '1회 승인 계약',
          value: diagnosis.tripleLimits.hasMinimumRun
            ? diagnosis.tripleLimits.manualLimitConfirmed
              ? '활성 (min(수동 한도, 승인 상한) 적용)'
              : '활성 (min(수동 한도, 승인 상한) 적용 · 원장 확인 필요)'
            : '일반 모의 모드 (기본 5주 또는 설정값)',
        },
      ],
    },
    'pl-track-a-shadow': {
      nodeId: 'pl-track-a-shadow',
      tone: autopilot?.policy.executionMode === 'shadow' ? 'active' : 'healthy',
      statusBadge: !diagnosis.hasAutopilotSnapshot
        ? '미연결 · 확인 대기'
        : autopilot?.policy.executionMode === 'shadow'
          ? presentationMode
            ? '선택됨 (비공개)'
            : '현재 Shadow 선택'
          : '가상 관전 연습',
      pulseIntensity: autopilot?.policy.executionMode === 'shadow' ? 0.65 : 0.35,
      shieldFlare: false,
      metrics: [
        { label: '모의 발주 여부', value: '0건 (가상 판단 로그만 기록)', tone: 'active' },
        { label: '추천 대상', value: '처음 기능을 익히는 초보자' },
      ],
    },
    'pl-track-a-autopilot': {
      nodeId: 'pl-track-a-autopilot',
      tone: !liveAvailable
        ? 'warning'
        : diagnosis.socketConflict.owner === 'manual'
          ? 'alert'
          : !diagnosis.hasAutopilotSnapshot
            ? 'warning'
            : diagnosis.newBuyAllowedNow
              ? 'active'
              : anyHardHalt
                ? 'alert'
                : anySoftRestrict || diagnosis.armBlocks.length > 0
                  ? 'warning'
                  : 'healthy',
      statusBadge: !liveAvailable
        ? '확인 대기 (오프라인)'
        : !diagnosis.hasAutopilotSnapshot
          ? '미연결 · 확인 대기'
          : autopilot?.armed
            ? diagnosis.phaseLabel
            : diagnosis.armBlocks.length > 0
              ? `차단 ${formatOntologyCount(diagnosis.armBlocks.length, '건', presentationMode)}`
              : presentationMode
                ? '가동 상태 비공개'
                : '가동 가능',
      pulseIntensity: diagnosis.newBuyAllowedNow ? 0.85 : 0.5,
      shieldFlare: diagnosis.socketConflict.conflictActive,
      metrics: [
        { label: '가동 상태', value: diagnosis.armStatusLabel, tone: diagnosis.phaseTone },
        {
          label: '신규 자동 매수',
          value: diagnosis.newBuyStatusLabel,
          tone: diagnosis.newBuyStatusTone,
        },
        { label: '실행 모드', value: diagnosis.executionModeLabel },
      ],
    },
    'pl-realtime-socket': {
      nodeId: 'pl-realtime-socket',
      tone:
        diagnosis.socketConflict.owner === 'manual'
          ? 'alert'
          : diagnosis.socketConflict.owner === 'morning'
            ? 'warning'
            : 'warning',
      statusBadge:
        diagnosis.socketConflict.owner === 'manual'
          ? '소켓 충돌(수동)!'
          : diagnosis.socketConflict.owner === 'morning'
            ? '장전 보호 점유 중'
            : '단일 점유 주의',
      pulseIntensity: diagnosis.socketConflict.conflictActive ? 1.0 : 0.6,
      shieldFlare: diagnosis.socketConflict.conflictActive,
      metrics: [
        { label: '현재 점유 주체', value: diagnosis.socketConflict.ownerLabel, tone: diagnosis.socketConflict.conflictActive ? 'alert' : 'healthy' },
        { label: '조치 안내', value: diagnosis.socketConflict.actionLabel, tone: 'warning' },
      ],
    },
    'pl-track-b-manual': {
      nodeId: 'pl-track-b-manual',
      tone: diagnosis.manualBlockingGates.length > 0 ? 'alert' : 'healthy',
      statusBadge: presentationMode
        ? '서버 게이트 ••건'
        : diagnosis.manualBlockingGates.length > 0
          ? `서버 차단 ${diagnosis.manualBlockingGates.length}건`
          : '서버 확인 · 폼 검증',
      pulseIntensity: diagnosis.manualBlockingGates.length > 0 ? 0.7 : 0.4,
      shieldFlare: diagnosis.manualBlockingGates.length > 0,
      metrics: [
        {
          label: '서버 독립 게이트',
          value: presentationMode
            ? '••건 확인'
            : diagnosis.manualBlockingGates.length > 0
              ? diagnosis.manualBlockingGates[0]
              : '서버 상태 기준 차단 0건',
          tone: diagnosis.manualBlockingGates.length > 0 ? 'alert' : 'active',
        },
        { label: '주문 폼 입력 확인', value: diagnosis.manualFormCheckNote },
      ],
    },
    'pl-order-receipt-vs-fill': {
      nodeId: 'pl-order-receipt-vs-fill',
      tone: ledgerStatus === 'error' ? 'alert' : ledgerStatus === 'ready' && aux.ledger.accepted > 0 ? 'warning' : 'healthy',
      statusBadge:
        ledgerStatus === 'error'
          ? '원장 조회 실패'
          : ledgerStatus === 'idle'
            ? '원장 확인 대기'
            : presentationMode
              ? '접수 •• · 체결 ••'
              : `접수 ${aux.ledger.accepted} · 체결 ${aux.ledger.filled}`,
      pulseIntensity: 0.4,
      shieldFlare: false,
      metrics: [
        { label: '핵심 원칙', value: '주문 접수(accepted) ≠ 체결 완료(filled)', tone: 'warning' },
        {
          label: '체결 완료',
          value:
            ledgerStatus === 'error'
              ? '원장 조회 실패'
              : ledgerStatus === 'idle'
                ? '확인 대기'
                : formatOntologyCount(aux.ledger.filled, '건', presentationMode),
        },
      ],
    },
    'pl-ledger-vs-broker': {
      nodeId: 'pl-ledger-vs-broker',
      tone:
        unresolvedCount > 0 || ledgerStatus === 'error'
          ? 'alert'
          : diagnosis.paperOrdersUnqueried || ledgerStatus === 'idle'
            ? 'healthy'
            : 'active',
      statusBadge:
        ledgerStatus === 'error'
          ? '원장 조회 실패'
          : ledgerStatus === 'idle'
            ? '원장 확인 대기'
            : diagnosis.paperOrdersUnqueried
              ? '당일 주문 조회 전'
              : '원장 대조 준비',
      pulseIntensity: unresolvedCount > 0 || ledgerStatus === 'error' ? 0.9 : 0.45,
      shieldFlare: unresolvedCount > 0,
      metrics: [
        { label: 'KIS 당일 주문', value: diagnosis.todayOrdersSummaryLabel },
        { label: '앱 주문 원장', value: diagnosis.ledgerSummaryLabel },
      ],
    },
    'pl-chart-holdings': {
      nodeId: 'pl-chart-holdings',
      tone:
        diagnosis.accountState === 'failed'
          ? 'alert'
          : diagnosis.accountState === 'queried' && kisPositions.length > 0
            ? 'active'
            : 'healthy',
      statusBadge:
        diagnosis.accountState === 'queried'
          ? `KIS 보유 ${formatOntologyCount(kisPositions.length, '종목', presentationMode)}`
          : diagnosis.accountFreshnessLabel,
      pulseIntensity: diagnosis.accountState === 'queried' && kisPositions.length > 0 ? 0.6 : 0.35,
      shieldFlare: false,
      metrics: [
        { label: 'KIS 보유 현황', value: leadHoldingName },
        {
          label: 'KIS 누적 평가손익',
          value:
            diagnosis.accountState !== 'queried'
              ? diagnosis.accountFreshnessLabel
              : pnlRaw === null
                ? '수동 조회 전'
                : formatOntologyWon(pnlRaw, presentationMode),
        },
        { label: '차트 표시', value: '매수/매도 마커 · 샹들리에 추적손절선' },
      ],
    },
    'pl-cancel-409-boundary': {
      nodeId: 'pl-cancel-409-boundary',
      tone: 'locked',
      statusBadge: cancelBoundaryBadge,
      pulseIntensity: 0.5,
      shieldFlare: false,
      metrics: [
        { label: '일반 모의(VTS)', value: 'API 정정·취소 409 비활성 (KIS 앱 수동 취소)', tone: 'locked' },
        { label: '1회 승인 예외', value: cancelBoundaryMetric },
      ],
    },
    'pl-instant-disarm': {
      nodeId: 'pl-instant-disarm',
      tone: !liveAvailable ? 'warning' : autopilot?.armed ? 'active' : 'healthy',
      statusBadge: !liveAvailable
        ? '확인 대기 (오프라인)'
        : !diagnosis.hasAutopilotSnapshot
          ? '미연결 · 확인 대기'
          : autopilot?.armed
            ? '즉시 해제 대기 가능'
            : '현재 비가동',
      pulseIntensity: 0.4,
      shieldFlare: false,
      metrics: [
        { label: '작동 시점', value: '가동 중 언제든 1클릭 즉시 멈춤', tone: 'active' },
        { label: '보유 종목 영향', value: '신규 매수만 중지 · 기존 보유분 별도 관리' },
      ],
    },
    'pl-auto-halt-5': {
      nodeId: 'pl-auto-halt-5',
      tone: !liveAvailable
        ? 'warning'
        : anyHardHalt
          ? 'alert'
          : anySoftRestrict || !diagnosis.hasAutopilotSnapshot
            ? 'warning'
            : 'locked',
      statusBadge: !liveAvailable
        ? '확인 대기 (오프라인)'
        : anyHardHalt
          ? '안전 정지·차단 활성'
          : anySoftRestrict
            ? '매수 보류·제한 활성'
            : !diagnosis.hasAutopilotSnapshot
              ? '정지·래치 확인 대기'
              : '활성 정지 없음',
      pulseIntensity: !liveAvailable ? 0.45 : anyHardHalt ? 0.95 : 0.55,
      shieldFlare: liveAvailable && anyHardHalt,
      metrics: diagnosis.activeLatchBadges.slice(0, 3).map((badge, idx) => ({
        label: idx === 0 ? '현재 활성 상태' : `추가 상태 #${idx}`,
        value: badge.label,
        tone: badge.tone,
      })),
    },
    'pl-unknown-recovery': {
      nodeId: 'pl-unknown-recovery',
      tone: !liveAvailable ? 'warning' : unresolvedCount > 0 || ledgerStatus === 'error' ? 'alert' : 'locked',
      statusBadge: !liveAvailable
        ? '확인 대기 (오프라인)'
        : ledgerStatus === 'error'
          ? '원장 조회 실패'
          : ledgerStatus === 'idle'
            ? '원장 확인 대기'
            : unresolvedCount > 0
              ? `복구 확인 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}`
              : presentationMode
                ? '미확정 ••건'
                : '미확정 0건 (정상)',
      pulseIntensity: liveAvailable && unresolvedCount > 0 ? 1.0 : 0.45,
      shieldFlare: liveAvailable && unresolvedCount > 0,
      metrics: [
        {
          label: '미확정 주문',
          value: !liveAvailable
            ? '확인 대기'
            : ledgerStatus === 'error'
              ? '원장 조회 실패'
              : ledgerStatus === 'idle'
                ? '확인 대기'
                : formatOntologyCount(unresolvedCount, '건', presentationMode),
          tone: !liveAvailable ? 'warning' : unresolvedCount > 0 || ledgerStatus === 'error' ? 'alert' : 'active',
        },
        {
          label: '행 상태별 복구',
          value: '재주문 금지 · 전송 중 대기 / 불명 복구 조회 / 수동 종결 복구',
        },
      ],
    },
    'pl-plane-l-lock': {
      nodeId: 'pl-plane-l-lock',
      tone: 'locked',
      statusBadge: '실거래 0원 영구 잠금',
      pulseIntensity: 0.65,
      shieldFlare: true,
      metrics: [
        { label: '실거래(Plane L)', value: '코드·정책 전 구간 영구 잠금', tone: 'locked' },
        { label: '허용 환경', value: 'DEMO(Plane A) · KIS 모의(VTS) 전용' },
      ],
    },
  };

  return {
    decks: PAPER_LENS_DECKS,
    xAxisTicks: PAPER_LENS_X_AXIS_TICKS,
    nodes: STATIC_PAPER_NODES,
    links: STATIC_PAPER_LINKS,
    nodeOverlays,
    diagnosis,
    scenarios: PAPER_SCENARIOS,
    topologyKey: STATIC_PAPER_TOPOLOGY_KEY,
  };
}

/**
 * 비활성 렌즈(`lens !== 'paper'`)에서는 즉시 `null`을 반환해
 * `system`·`strategy` 렌즈의 CPU·메모리·토폴로지 안정성에 영향 0을 보장한다.
 */
export function buildPaperLensGraphIfActive(
  lens: OntologyLens,
  slice: OntologyWorkbenchSlice,
  aux: LiveAuxiliaryData,
  options: BuildPaperLensOptions,
): PaperLensGraph | null {
  if (lens !== 'paper') return null;
  return buildPaperLensGraph(slice, aux, options);
}
