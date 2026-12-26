/**
 * `/ontology?lens=paper` 5층 모의매매 초보자 사용법 그래프 빌더 & 4D 시나리오 해석기.
 *
 * - 비활성 렌즈(`lens !== 'paper'`)에서는 `buildPaperLensGraphIfActive()`가 즉시 `null`을 반환해
 *   `system`·`strategy` 렌즈의 성능과 `computeTopologyKey` 안정성에 0 영향을 보장한다.
 * - PM-03 불변식: `PAPER_LENS_NODES`·`PAPER_LENS_LINKS`는 정적 불변 참조를 유지하고
 *   `topologyKey`가 3초 폴링에서 변하지 않도록 보장해 불필요한 3D 지오메트리 재빌드를 차단한다.
 */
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
  const { state, connection, paperRisk, performanceSummary } = slice;
  const autopilot = slice.autopilot ?? readAutopilotSnapshot(state);
  const diagnosis = derivePaperLiveDiagnosis(slice, aux, presentationMode);

  const hasKisCredentials = autopilot ? autopilot.session.hasKisCredentials : connection.configured;
  const unresolvedCount = paperRisk?.unresolvedCount ?? (aux.ledger.sending + aux.ledger.unknown);
  const halted = state.risk.halted === true;
  const lossLatchLocked = autopilot?.lossLatch.locked === true;
  const activeStrategies = state.strategies.filter(s => s.active);
  const leadStrategyName =
    state.strategies.length > 0
      ? formatOntologyStrategyLabel(state.strategies[0].name, 0, presentationMode)
      : '등록 전략 없음';

  const kisPositions = connection.balance?.positions ?? [];
  const demoPositions = state.positions.map(p => {
    const inst = state.instruments.find(i => i.code === p.code);
    return { code: p.code, name: inst?.name ?? p.code, qty: p.qty };
  });
  const effectiveHoldings = connection.balance ? kisPositions : demoPositions;
  const leadHoldingName =
    effectiveHoldings.length > 0
      ? formatOntologyHoldingLabel(effectiveHoldings[0].name, 0, presentationMode)
      : '보유 종목 없음';

  const pnlRaw =
    connection.balance && performanceSummary?.totalPnlWon !== null && performanceSummary?.totalPnlWon !== undefined
      ? performanceSummary.totalPnlWon
      : null;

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
      tone: diagnosis.accountBalanceUnqueried ? 'healthy' : diagnosis.accountFreshnessTone,
      statusBadge: diagnosis.accountFreshnessLabel,
      pulseIntensity: diagnosis.accountBalanceUnqueried ? 0.45 : 0.6,
      shieldFlare: false,
      metrics: [
        { label: '잔고 상태', value: diagnosis.accountFreshnessLabel, tone: diagnosis.accountFreshnessTone },
        {
          label: '모의 예수금',
          value: diagnosis.accountBalanceUnqueried
            ? '수동 조회 전'
            : formatOntologyWon(connection.balance?.cash, presentationMode),
        },
        {
          label: '총 평가자산',
          value: diagnosis.accountBalanceUnqueried
            ? '수동 조회 전'
            : formatOntologyWon(connection.balance?.totalEquity, presentationMode),
        },
      ],
    },
    'pl-market-quote': {
      nodeId: 'pl-market-quote',
      tone: 'healthy',
      statusBadge: '수동 조회 선행 필수',
      pulseIntensity: 0.35,
      shieldFlare: false,
      metrics: [
        { label: '종목 입력', value: '6자리 코드 · 빠른 칩 선택' },
        { label: '확인 항목', value: '현재가 · 호가단위 · 상/하한가' },
      ],
    },
    'pl-global-risk': {
      nodeId: 'pl-global-risk',
      tone: halted ? 'alert' : 'locked',
      statusBadge: halted ? '긴급정지 ON' : '1차 안전 울타리',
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
      tone: lossLatchLocked ? 'alert' : 'locked',
      statusBadge: lossLatchLocked ? '손실 한도 잠금' : 'min(전역, 자율) 적용',
      pulseIntensity: lossLatchLocked ? 0.9 : 0.55,
      shieldFlare: lossLatchLocked,
      metrics: [
        { label: '자율 실효 1회', value: diagnosis.tripleLimits.autopilotMaxOrder, tone: 'active' },
        { label: '자율 실효 종목', value: diagnosis.tripleLimits.autopilotMaxPosition },
        { label: '자율 실효 일손실', value: diagnosis.tripleLimits.autopilotDailyLoss },
      ],
    },
    'pl-signalbook-prep': {
      nodeId: 'pl-signalbook-prep',
      tone: autopilot?.signalBook && autopilot.signalBook.candidates.length > 0 ? 'active' : 'healthy',
      statusBadge: autopilot?.signalBook
        ? `후보 ${formatOntologyCount(autopilot.signalBook.candidates.length, '종목', presentationMode)}`
        : '후보 큐 대기',
      pulseIntensity: 0.45,
      shieldFlare: false,
      metrics: [
        {
          label: '후보 종목',
          value: autopilot?.signalBook
            ? formatOntologyCount(autopilot.signalBook.candidates.length, '종목', presentationMode)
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
      tone: 'healthy',
      statusBadge: `수동 최대 ${diagnosis.tripleLimits.manualMaxQty}`,
      pulseIntensity: 0.4,
      shieldFlare: false,
      metrics: [
        { label: '수동 수량 상한', value: diagnosis.tripleLimits.manualMaxQty },
        { label: '1회 승인 계약', value: diagnosis.tripleLimits.hasMinimumRun ? '활성 (승인 상한 동시 적용)' : '일반 모의 모드' },
      ],
    },
    'pl-track-a-shadow': {
      nodeId: 'pl-track-a-shadow',
      tone: autopilot?.policy.executionMode === 'shadow' ? 'active' : 'healthy',
      statusBadge:
        autopilot?.policy.executionMode === 'shadow'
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
      tone: diagnosis.socketConflict.conflictActive
        ? 'alert'
        : autopilot?.armed
          ? 'active'
          : diagnosis.armBlocks.length > 0
            ? 'warning'
            : 'healthy',
      statusBadge: autopilot?.armed
        ? diagnosis.phaseLabel
        : diagnosis.armBlocks.length > 0
          ? `차단 ${formatOntologyCount(diagnosis.armBlocks.length, '건', presentationMode)}`
          : '가동 준비됨',
      pulseIntensity: autopilot?.armed ? 0.85 : 0.5,
      shieldFlare: diagnosis.socketConflict.conflictActive,
      metrics: [
        { label: '운용 단계', value: diagnosis.phaseLabel, tone: diagnosis.phaseTone },
        { label: '실행 모드', value: diagnosis.executionModeLabel },
        {
          label: '가동 차단 사유',
          value:
            diagnosis.armBlocks.length === 0
              ? '0건 (가동 가능)'
              : formatOntologyCount(diagnosis.armBlocks.length, '건', presentationMode),
          tone: diagnosis.armBlocks.length > 0 ? 'warning' : 'active',
        },
      ],
    },
    'pl-realtime-socket': {
      nodeId: 'pl-realtime-socket',
      tone: diagnosis.socketConflict.conflictActive ? 'alert' : 'warning',
      statusBadge: diagnosis.socketConflict.conflictActive ? '소켓 충돌 감지!' : '단일 점유 주의',
      pulseIntensity: diagnosis.socketConflict.conflictActive ? 1.0 : 0.6,
      shieldFlare: diagnosis.socketConflict.conflictActive,
      metrics: [
        { label: '현재 점유 주체', value: diagnosis.socketConflict.ownerLabel, tone: diagnosis.socketConflict.conflictActive ? 'alert' : 'healthy' },
        { label: '충돌 규칙', value: '수동 실시간 ON → 자동 가동 차단 (socket-manual)', tone: 'warning' },
      ],
    },
    'pl-track-b-manual': {
      nodeId: 'pl-track-b-manual',
      tone: unresolvedCount > 0 || halted ? 'alert' : 'warning',
      statusBadge: `게이트 ${diagnosis.manualBlockingGates.length}건 확인`,
      pulseIntensity: 0.45,
      shieldFlare: unresolvedCount > 0 || halted,
      metrics: [
        { label: '잠금 해제 조건', value: '시세·일봉 조회 선행 + 11개 게이트 통과' },
        { label: '대표 현재 사유', value: diagnosis.manualBlockingGates[0] ?? '주문 준비 가능' },
      ],
    },
    'pl-order-receipt-vs-fill': {
      nodeId: 'pl-order-receipt-vs-fill',
      tone: aux.ledger.accepted > 0 ? 'warning' : 'healthy',
      statusBadge: presentationMode
        ? '접수 •• · 체결 ••'
        : `접수 ${aux.ledger.accepted} · 체결 ${aux.ledger.filled}`,
      pulseIntensity: 0.4,
      shieldFlare: false,
      metrics: [
        { label: '핵심 원칙', value: '주문 접수(accepted) ≠ 체결 완료(filled)', tone: 'warning' },
        { label: '체결 완료', value: formatOntologyCount(aux.ledger.filled, '건', presentationMode) },
      ],
    },
    'pl-ledger-vs-broker': {
      nodeId: 'pl-ledger-vs-broker',
      tone: unresolvedCount > 0 ? 'alert' : diagnosis.paperOrdersUnqueried ? 'healthy' : 'active',
      statusBadge: diagnosis.paperOrdersUnqueried ? '당일 주문 조회 전' : '원장 대조 준비',
      pulseIntensity: unresolvedCount > 0 ? 0.9 : 0.45,
      shieldFlare: unresolvedCount > 0,
      metrics: [
        { label: 'KIS 당일 주문', value: diagnosis.todayOrdersSummaryLabel },
        { label: '앱 주문 원장', value: diagnosis.ledgerSummaryLabel },
      ],
    },
    'pl-chart-holdings': {
      nodeId: 'pl-chart-holdings',
      tone: effectiveHoldings.length > 0 ? 'active' : 'healthy',
      statusBadge: `보유 ${formatOntologyCount(effectiveHoldings.length, '종목', presentationMode)}`,
      pulseIntensity: effectiveHoldings.length > 0 ? 0.6 : 0.35,
      shieldFlare: false,
      metrics: [
        { label: '대표 보유 종목', value: leadHoldingName },
        {
          label: '누적 평가손익',
          value: pnlRaw === null ? '수동 조회 전' : formatOntologyWon(pnlRaw, presentationMode),
        },
        { label: '차트 표시', value: '매수/매도 마커 · 샹들리에 추적손절선' },
      ],
    },
    'pl-cancel-409-boundary': {
      nodeId: 'pl-cancel-409-boundary',
      tone: 'locked',
      statusBadge: diagnosis.tripleLimits.cancelProbeEnabled ? 'cancelProbe 예외 활성' : 'VTS 409 미지원',
      pulseIntensity: 0.5,
      shieldFlare: false,
      metrics: [
        { label: '일반 모의(VTS)', value: 'API 정정·취소 409 비활성 (KIS 앱 처리)', tone: 'locked' },
        {
          label: '1회 승인 예외',
          value: diagnosis.tripleLimits.cancelProbeEnabled ? 'cancelProbe 1회 한정 열림' : '미활성 (일반 모드)',
        },
      ],
    },
    'pl-instant-disarm': {
      nodeId: 'pl-instant-disarm',
      tone: autopilot?.armed ? 'active' : 'healthy',
      statusBadge: autopilot?.armed ? '즉시 해제 대기 가능' : '현재 비가동',
      pulseIntensity: 0.4,
      shieldFlare: false,
      metrics: [
        { label: '작동 시점', value: '가동 중 언제든 1클릭 즉시 멈춤', tone: 'active' },
        { label: '보유 종목 영향', value: '신규 매수만 중지 · 기존 보유 유지' },
      ],
    },
    'pl-auto-halt-5': {
      nodeId: 'pl-auto-halt-5',
      tone:
        halted || unresolvedCount > 0 || lossLatchLocked
          ? 'alert'
          : diagnosis.activeLatchBadges[0]?.tone === 'warning'
            ? 'warning'
            : 'locked',
      statusBadge:
        halted || unresolvedCount > 0 || lossLatchLocked ? '안전 정지 발동!' : '5종 자동 감시 중',
      pulseIntensity: halted || unresolvedCount > 0 || lossLatchLocked ? 0.95 : 0.55,
      shieldFlare: halted || unresolvedCount > 0 || lossLatchLocked,
      metrics: diagnosis.activeLatchBadges.slice(0, 3).map((badge, idx) => ({
        label: idx === 0 ? '현재 래치' : `추가 상태 #${idx}`,
        value: badge.label,
        tone: badge.tone,
      })),
    },
    'pl-unknown-recovery': {
      nodeId: 'pl-unknown-recovery',
      tone: unresolvedCount > 0 ? 'alert' : 'locked',
      statusBadge:
        unresolvedCount > 0
          ? `복구 필요 ${formatOntologyCount(unresolvedCount, '건', presentationMode)}`
          : '미확정 0건 (정상)',
      pulseIntensity: unresolvedCount > 0 ? 1.0 : 0.45,
      shieldFlare: unresolvedCount > 0,
      metrics: [
        { label: '미확정 주문', value: formatOntologyCount(unresolvedCount, '건', presentationMode), tone: unresolvedCount > 0 ? 'alert' : 'active' },
        { label: '복구 순서', value: '1단계 불명 복구 조회 → 2단계 선택 주문 연결' },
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
